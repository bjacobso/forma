import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const cli = resolve(import.meta.dirname, "../dist/cli.mjs");
const dirs: string[] = [];

function workspace(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "forma-md-cli-"));
  dirs.push(dir);
  for (const [name, source] of Object.entries(files)) {
    writeFileSync(join(dir, name), source, "utf8");
  }
  return dir;
}

function run(cwd: string, args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
  });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("literate Markdown CLI support", { timeout: 30_000 }, () => {
  it("checks, runs, and tests multi-block .md files while skipping non-Forma and ignore fences", () => {
    const md = [
      "---",
      "title: Pricing Rules",
      "---",
      "",
      "# Pricing Rules",
      "",
      "Some introductory prose with `inline code`.",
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
      "An illustrative invalid snippet that must be ignored:",
      "",
      "```forma ignore",
      '(+ 1 "this-error-is-ignored")',
      "```",
      "",
      "And the executable expression:",
      "",
      "```lisp",
      "(double 21)",
      "```",
      "",
    ].join("\n");

    const dir = workspace({ "pricing.md": md });

    const checkRes = run(dir, ["check", "pricing.md"]);
    expect(checkRes.status).toBe(0);
    expect(checkRes.stdout).toBe("");
    expect(checkRes.stderr).toBe("0 errors, 0 warnings\n");

    const runRes = run(dir, ["run", "pricing.md"]);
    expect(runRes.status).toBe(0);
    expect(runRes.stdout).toBe("42\n");
    expect(runRes.stderr).toBe("");

    const testMd = [
      "# Math Tests",
      "",
      "```forma",
      '(import "forma:test" [test is=])',
      "(: inc (-> Int Int))",
      "(define inc [x] (+ x 1))",
      '(test "inc adds one" (is= (inc 41) 42))',
      "```",
      "",
    ].join("\n");
    writeFileSync(join(dir, "math-test.md"), testMd, "utf8");

    const testRes = run(dir, ["test", "math-test.md"]);
    expect(testRes.status).toBe(0);
    expect(testRes.stdout).toContain("PASS inc adds one");
    expect(testRes.stdout).toContain("1 passed, 0 failed");
  });

  it("remaps diagnostic spans in multi-block .md files to exact Markdown line:col", () => {
    // Line 1: # Broken Spec
    // Line 2: (blank)
    // Line 3: ```forma
    // Line 4: (: add-one (-> Int Int))
    // Line 5: (define add-one [x] (+ x 1))
    // Line 6: ```
    // Line 7: (blank)
    // Line 8: ## Second block
    // Line 9: (blank)
    // Line 10: ```forma
    // Line 11: (define bad (+ 1 "nope"))
    // Line 12: ```
    const md = [
      "# Broken Spec",
      "",
      "```forma",
      "(: add-one (-> Int Int))",
      "(define add-one [x] (+ x 1))",
      "```",
      "",
      "## Second block",
      "",
      "```forma",
      '(define bad (+ 1 "nope"))',
      "```",
      "",
    ].join("\n");

    const dir = workspace({ "broken.forma.md": md });

    const humanRes = run(dir, ["check", "broken.forma.md"]);
    expect(humanRes.status).toBe(1);
    expect(humanRes.stderr).toContain("broken.forma.md:11:");
    expect(humanRes.stderr).toContain('(define bad (+ 1 "nope"))');

    const jsonRes = run(dir, ["check", "broken.forma.md", "--json"]);
    expect(jsonRes.status).toBe(1);
    const parsed = JSON.parse(jsonRes.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.diagnostics.length).toBeGreaterThanOrEqual(1);
    const first = parsed.diagnostics[0];
    expect(first.span.startLine).toBe(11);
    // `"nope"` starts at 1-based column 18 on line 11: `(define bad (+ 1 "nope"))`
    expect(first.span.startColumn).toBe(18);
  });

  it("formats only fenced Forma/Lisp blocks in .md files and preserves surrounding prose verbatim", () => {
    const proseBefore = [
      "---",
      "title: Keep Me Verbatim",
      "---",
      "",
      "# Domain Rules",
      "",
      "| Column A | Column B |",
      "| -------- | -------- |",
      "|  spaced  |  table!  |",
      "",
      "```ts",
      "const   unformattedTs   =   1;",
      "```",
      "",
      "```forma ignore",
      "(+   1    2)",
      "```",
      "",
    ].join("\n");

    const proseMiddle = [
      "",
      "Some **carefully   spaced** prose between blocks.",
      "",
    ].join("\n");

    const proseAfter = [
      "",
      "Trailing notes with intentional  spaces.",
      "",
    ].join("\n");

    const rawMd = `${proseBefore}\`\`\`forma\n(+   1    2)\n\`\`\`\n${proseMiddle}\`\`\`lisp\n(define   x   (*   3   4))\n\`\`\`\n${proseAfter}`;
    const dir = workspace({ "doc.md": rawMd });

    const checkBefore = run(dir, ["fmt", "doc.md", "--check"]);
    expect(checkBefore.status).toBe(1);
    expect(checkBefore.stdout).toBe("doc.md\n");
    expect(readFileSync(join(dir, "doc.md"), "utf8")).toBe(rawMd);

    const fmtRes = run(dir, ["fmt", "doc.md"]);
    expect(fmtRes.status).toBe(0);

    const after = readFileSync(join(dir, "doc.md"), "utf8");
    expect(after).toContain("(+ 1 2)");
    expect(after).toContain("(define x (* 3 4))");
    // Surrounding prose, frontmatter, table, non-Forma fence, and ignored fence are preserved byte-for-byte.
    expect(after.startsWith(proseBefore)).toBe(true);
    expect(after).toContain(proseMiddle);
    expect(after.endsWith(proseAfter)).toBe(true);

    const checkAfter = run(dir, ["fmt", "doc.md", "--check"]);
    expect(checkAfter.status).toBe(0);
  });

  it("supports forma store init, export --format md, and import with prose-only vs semantic edits", () => {
    const ontologyMd = [
      "# Billing Ontology",
      "",
      "Invoices track customer charges.",
      "",
      "```forma",
      "(export Invoice total-cents)",
      "(type Invoice {:id String :subtotal Int :tax Int})",
      "(: total-cents (-> Invoice Int))",
      "(define total-cents [inv] (+ (:subtotal inv) (:tax inv)))",
      "```",
      "",
    ].join("\n");

    const dir = workspace({ "ontology.md": ontologyMd });

    // 1. init from .md
    const initRes = run(dir, ["store", "init", "ontology.md", "--json"]);
    expect(initRes.status).toBe(0);
    const initJson = JSON.parse(initRes.stdout);
    expect(initJson.ok).toBe(true);
    expect(initJson.value.files).toEqual(["ontology.md"]);
    expect(initJson.value.snapshot.definitionCount).toBeGreaterThanOrEqual(2);
    const head0 = initJson.value.snapshot.hash as string;

    // 2. export --format md
    const exportDir = join(dir, "exported-md");
    const exportRes = run(dir, ["store", "export", "--out", exportDir, "--format", "md", "--json"]);
    expect(exportRes.status).toBe(0);
    const exportJson = JSON.parse(exportRes.stdout);
    expect(exportJson.ok).toBe(true);
    expect(exportJson.value.format).toBe("md");
    expect(exportJson.value.files).toEqual(["ontology.md"]);
    const exportedPath = join(exportDir, "ontology.md");
    expect(existsSync(exportedPath)).toBe(true);
    const exportedText = readFileSync(exportedPath, "utf8");
    expect(exportedText).toContain("```forma");
    expect(exportedText).toContain("total-cents");

    // 3. prose-only edit -> import produces 0 semantic operations
    const proseOnlyEdit = ontologyMd.replace(
      "Invoices track customer charges.",
      "Invoices track customer charges and regional VAT.",
    );
    writeFileSync(join(dir, "ontology.md"), proseOnlyEdit, "utf8");
    const proseImportRes = run(dir, ["store", "import", "ontology.md", "--json"]);
    expect(proseImportRes.status).toBe(0);
    const proseImportJson = JSON.parse(proseImportRes.stdout);
    expect(proseImportJson.ok).toBe(true);
    expect(proseImportJson.value.changed).toBe(false);
    expect(proseImportJson.value.operations).toEqual([]);
    expect(proseImportJson.value.snapshot.hash).toBe(head0);

    // 4. semantic edit -> import commits a new snapshot
    const semanticEdit = proseOnlyEdit.replace(
      "(+ (:subtotal inv) (:tax inv))",
      "(+ (+ (:subtotal inv) (:tax inv)) 0)",
    );
    writeFileSync(join(dir, "ontology.md"), semanticEdit, "utf8");
    const semanticImportRes = run(dir, ["store", "import", "ontology.md", "--json"]);
    expect(semanticImportRes.status).toBe(0);
    const semanticImportJson = JSON.parse(semanticImportRes.stdout);
    expect(semanticImportJson.ok).toBe(true);
    expect(semanticImportJson.value.changed).toBe(true);
    expect(semanticImportJson.value.snapshot.hash).not.toBe(head0);

    // 5. surgical re-export into an existing .md file preserves custom human prose
    const customExportMd = [
      "# Custom Human Heading",
      "",
      "Hand-written architectural rationale that must survive re-export.",
      "",
      "```forma",
      "(export Invoice total-cents)",
      "```",
      "",
    ].join("\n");
    writeFileSync(exportedPath, customExportMd, "utf8");
    const reexportRes = run(dir, ["store", "export", "--out", exportDir, "--format", "md", "--json"]);
    expect(reexportRes.status).toBe(0);
    const reexported = readFileSync(exportedPath, "utf8");
    expect(reexported).toContain("# Custom Human Heading");
    expect(reexported).toContain("Hand-written architectural rationale that must survive re-export.");
    expect(reexported).toContain("(+ (+ (:subtotal inv) (:tax inv)) 0)");
  });
});
