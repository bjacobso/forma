import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import * as Editor from "../src/Editor.js";
import * as Engine from "../src/Engine.js";
import {
  classifyModuleSyntax,
  hasTopLevelExportForms,
  hasTopLevelImportForms,
  hasTopLevelModuleForms,
} from "../src/Modules.js";
import * as Reader from "../src/Reader.js";
import { LanguageSession } from "../src/Session.js";

describe("parsed top-level module syntax classification", () => {
  test("ignores comments, string literals, quoted forms, and nested forms", () => {
    const nonModuleSources = [
      "",
      "(+ 1 2)",
      "; (import demo)\n(+ 1 2)",
      "; (export x)\n; (export-from \"./a.lisp\" [x])\n42",
      '"(import demo)"\n(+ 1 2)',
      '"""(import demo)\n(export x)"""',
      "'(import demo)",
      "`(export x)",
      "(quote (import demo))",
      '(define f [] "(export x)")',
      "(define f [import] (import 1))",
      "(let [export (fn [x] x)] (export 1))",
      "[(import demo)]",
      "{:a (export x)}",
      '"(import demo', // unterminated string literal
    ];

    for (const source of nonModuleSources) {
      const result = classifyModuleSyntax(source);
      expect(result.hasTopLevelModuleForms, source).toBe(false);
      expect(result.hasTopLevelImportForms, source).toBe(false);
      expect(result.hasTopLevelExportForms, source).toBe(false);
      expect(hasTopLevelModuleForms(source), source).toBe(false);
      expect(hasTopLevelImportForms(source), source).toBe(false);
      expect(hasTopLevelExportForms(source), source).toBe(false);
    }
  });

  test("recognizes real top-level import, export, and export-from forms including whitespace and comments", () => {
    expect(classifyModuleSyntax('(import "./a.lisp" [x])')).toMatchObject({
      hasTopLevelModuleForms: true,
      hasTopLevelImportForms: true,
      hasTopLevelExportForms: false,
      hasParseErrors: false,
    });

    expect(classifyModuleSyntax("(export x)")).toMatchObject({
      hasTopLevelModuleForms: true,
      hasTopLevelImportForms: false,
      hasTopLevelExportForms: true,
      hasParseErrors: false,
    });

    expect(classifyModuleSyntax('(export-from "./a.lisp" [x])')).toMatchObject({
      hasTopLevelModuleForms: true,
      hasTopLevelImportForms: false,
      hasTopLevelExportForms: true,
      hasParseErrors: false,
    });

    const withWhitespaceAndComments = `
      ; header comment
      (
        ; comment before head
        import "./a.lisp" [x])
      (  export [x])
    `;
    expect(classifyModuleSyntax(withWhitespaceAndComments)).toMatchObject({
      hasTopLevelModuleForms: true,
      hasTopLevelImportForms: true,
      hasTopLevelExportForms: true,
      hasParseErrors: false,
    });
  });

  test("reuses already-parsed SExpr arrays and ParseResult inputs", () => {
    const source = '(import "./a.lisp" [x]) (export x)';
    const parsedResult = Reader.parse(source);
    const parsedExprs = Effect.runSync(Reader.parseManyToSExpr(source));

    expect(classifyModuleSyntax(source, parsedResult)).toMatchObject({
      hasTopLevelModuleForms: true,
      hasTopLevelImportForms: true,
      hasTopLevelExportForms: true,
      hasParseErrors: false,
    });
    expect(classifyModuleSyntax(source, parsedExprs)).toMatchObject({
      hasTopLevelModuleForms: true,
      hasTopLevelImportForms: true,
      hasTopLevelExportForms: true,
      hasParseErrors: false,
    });

    const nonModuleSource = '; (import demo)\n(+ 1 2)';
    const nonModuleExprs = Effect.runSync(Reader.parseManyToSExpr(nonModuleSource));
    expect(hasTopLevelModuleForms(nonModuleSource, nonModuleExprs)).toBe(false);
  });

  test("handles incomplete top-level edits gracefully without throwing", () => {
    const unclosedImport = classifyModuleSyntax("(import");
    expect(unclosedImport.hasTopLevelModuleForms).toBe(true);
    expect(unclosedImport.hasTopLevelImportForms).toBe(true);
    expect(unclosedImport.hasTopLevelExportForms).toBe(false);
    expect(unclosedImport.hasParseErrors).toBe(true);

    const partialImport = classifyModuleSyntax('(import "./a.lisp"');
    expect(partialImport.hasTopLevelModuleForms).toBe(true);
    expect(partialImport.hasTopLevelImportForms).toBe(true);
    expect(partialImport.hasParseErrors).toBe(true);

    const unclosedExport = classifyModuleSyntax("(export");
    expect(unclosedExport.hasTopLevelModuleForms).toBe(true);
    expect(unclosedExport.hasTopLevelImportForms).toBe(false);
    expect(unclosedExport.hasTopLevelExportForms).toBe(true);
    expect(unclosedExport.hasParseErrors).toBe(true);
  });
});

describe("engine routing with parsed module classification", () => {
  test("preserves per-expression results for comments, strings, quoted forms, and nested forms", () => {
    const baseline = Engine.typecheck({ source: "(+ 1 2)", result: "per-expression" });
    expect(baseline.diagnostics).toEqual([]);
    expect(baseline.display).toBe("Int");
    expect(baseline.expressionTypes?.map((e) => e.display)).toEqual(["Int"]);

    const commented = Engine.typecheck({
      source: "; (import demo)\n(+ 1 2)",
      result: "per-expression",
    });
    expect(commented.diagnostics).toEqual([]);
    expect(commented.display).toBe("Int");
    expect(commented.expressionTypes?.map((e) => e.display)).toEqual(["Int"]);

    const stringThenExpr = Engine.typecheck({
      source: '"(import demo)"\n(+ 1 2)',
      result: "per-expression",
    });
    expect(stringThenExpr.diagnostics).toEqual([]);
    expect(stringThenExpr.display).toBe("Int");
    expect(stringThenExpr.expressionTypes?.map((e) => e.display)).toEqual(["String", "Int"]);

    const stringOnly = Engine.typecheck({
      source: '"(import demo)"',
      result: "per-expression",
    });
    expect(stringOnly.diagnostics).toEqual([]);
    expect(stringOnly.display).toBe("String");
    expect(stringOnly.expressionTypes?.map((e) => e.display)).toEqual(["String"]);

    const quoted = Engine.typecheck({
      source: "'(import demo)",
      result: "per-expression",
    });
    expect(quoted.diagnostics).toEqual([]);
    expect(quoted.expressionTypes?.length).toBe(1);

    const nestedString = Engine.typecheck({
      source: '(define f [] "(export x)")',
      result: "per-expression",
    });
    expect(nestedString.diagnostics).toEqual([]);
    expect(nestedString.expressionTypes?.length).toBe(1);

    const shadowedParam = Engine.typecheck({
      source: "(define f [import] (import 1))",
      result: "per-expression",
    });
    expect(shadowedParam.diagnostics).toEqual([]);
    expect(shadowedParam.expressionTypes?.length).toBe(1);
  });

  test("routes real top-level module forms and reports precise diagnostics for incomplete edits", () => {
    const realModule = Engine.typecheck({
      source: "(export x)\n(define x 42)",
    });
    expect(realModule.diagnostics).toEqual([]);
    expect(realModule.display).toBe("Int");

    const malformed = Engine.typecheck({
      source: "(import",
    });
    expect(malformed.diagnostics.length).toBeGreaterThan(0);
    expect(malformed.diagnostics[0]?.code).toBe("read/syntax");
    expect(malformed.diagnostics[0]?.message).toContain("Unclosed list");
  });

  test("gives explicit project configuration precedence over top-level syntax classification", () => {
    const session = new LanguageSession({
      id: "project-precedence",
      projects: [{ id: "app", base: "app/project", prelude: "./prelude.lisp", modules: ["app/main.lisp"] }],
    });
    session.rememberSource({
      id: "app/prelude.lisp",
      kind: "source",
      text: "(export answer)\n(define answer 41)",
    });

    // Source has NO top-level import/export forms, yet explicit project config
    // routes it through the module graph so the project prelude binding resolves.
    const checked = Engine.typecheck({
      session,
      sourceId: "app/main.lisp",
      source: "(+ answer 1)",
    });
    expect(checked.diagnostics).toEqual([]);
    expect(checked.display).toBe("Int");
  });
});

describe("editor symbol indexing with parsed module classification", () => {
  test("does not isolate documents that only mention import in a comment, while honoring explicit moduleSourceIds", () => {
    const docs: Editor.SymbolDocument[] = [
      { sourceId: "shared.lisp", source: "; (import demo)\n(define helper [x] x)" },
      { sourceId: "user.lisp", source: "(helper 1)" },
    ];

    const defaultIndex = Editor.indexSymbols(docs);
    const helperDef = defaultIndex.definitions.find((d) => d.name === "helper");
    const helperRef = defaultIndex.references.find((r) => r.name === "helper");
    expect(helperDef).toBeDefined();
    expect(helperRef?.definition).toBe(helperDef?.key);

    // Explicit moduleSourceIds still takes precedence and isolates shared.lisp.
    const explicitModuleIndex = Editor.indexSymbols(docs, {
      moduleSourceIds: ["shared.lisp", "user.lisp"],
    });
    const isolatedRef = explicitModuleIndex.references.find((r) => r.name === "helper");
    expect(isolatedRef?.definition).toBeUndefined();
  });
});
