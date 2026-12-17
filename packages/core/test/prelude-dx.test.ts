import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { checkPrelude } from "../src/Preludes.js";
import { bootstrapFromSources, elaborateProgram } from "../src/Descriptor.js";
import { DiagnosticCatalog } from "../src/Diagnostic.js";
import { Reader, Evaluator } from "../src/index.js";
import { Env } from "../src/Env.js";
import { defaultBuiltins } from "../src/builtins/index.js";

describe("prelude authoring DX diagnostics", () => {
  test("non-callable nil in :check names callee, form slot, and prelude line:col", () => {
    const preludeSource = `(type QueryIR {:kind "Query" :name Symbol :items (List String)})
(form (query name {:keys [filter]})
  "Declare a query."
  :examples ["(query users)"]
  :types {:name (Declares Query) :filter (Optional String)}
  :check (fn [holes]
    (let [xs (filter (fn [x] true) ["a" "b"])]
      []))
  :ir QueryIR
  {:kind "Query" :name name :items []})`;

    const prelude = bootstrapFromSources([{ sourceId: "my-prelude.lisp", source: preludeSource }]);
    const result = elaborateProgram("(query users)", { prelude, sourceId: "app.lisp" });

    expect(result.ok).toBe(false);
    const diag = result.diagnostics.find((d) => d.severity === "error");
    expect(diag).toBeDefined();
    expect(diag!.message).toContain("Cannot call nil as function");
    expect(diag!.message).toContain("'filter' evaluated to nil");
    expect(diag!.message).toContain("from form slot :filter");
    expect(diag!.message).toMatch(/my-prelude\.lisp:7:\d+/);
  });

  test("compile-time evaluator also names callee, form slot, and line:col on non-callable call", () => {
    const exprs = Reader.toSExprMany(Reader.parse("\n(filter (fn [x] x) [1 2])").redTree, "hook.lisp");
    const holes = new Map<string, Evaluator.KValue>([[":filter", null]]);
    const env = Env.empty().bind("__holes", holes).bind("filter", null);

    const exit = Effect.runSync(
      Effect.result(Evaluator.evaluateCompileTimeExprs(exprs, { env, builtins: defaultBuiltins, stepLimit: 1000 })),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      expect(exit.failure.message).toContain("Cannot call nil as function");
      expect(exit.failure.message).toContain("'filter' evaluated to nil");
      expect(exit.failure.message).toContain("from form slot :filter");
      expect(exit.failure.message).toContain("hook.lisp:2:2");
    }
  });

  test("checkPrelude emits a non-fatal warning when a form slot shadows a core builtin", () => {
    const preludeSource = `(type QueryIR {:kind "Query" :name Symbol :filter (Optional String)})
(form (query name {:keys [filter]})
  "Declare a query."
  :examples ["(query users)"]
  :types {:name (Declares Query) :filter (Optional String)}
  :ir QueryIR
  {:kind "Query" :name name :filter filter})`;

    const result = checkPrelude([{ sourceId: "query.lisp", source: preludeSource }], {
      catalog: new DiagnosticCatalog(),
    });

    expect(result.ok).toBe(true);
    const warning = result.diagnostics.find((d) => d.code === "prelude/shadowed-builtin");
    expect(warning).toBeDefined();
    expect(warning!.severity).toBe("warning");
    expect(warning!.message).toContain("filter");
    expect(warning!.message).toContain("nil");
    expect(warning!.span).toMatchObject({ sourceId: "query.lisp", startLine: 2 });
  });

  test("unbound builtin in a prelude :check hook reports Unbound variable with span", () => {
    const preludeSource = `(type ItemIR {:kind "Item" :name Symbol})
(form (item name)
  "Declare an item."
  :examples ["(item alpha)"]
  :types {:name (Declares Item)}
  :check (fn [holes]
    (nonexistent-builtin name))
  :ir ItemIR
  {:kind "Item" :name name})`;

    const prelude = bootstrapFromSources([{ sourceId: "item-prelude.lisp", source: preludeSource }]);
    const result = elaborateProgram("(item alpha)", { prelude, sourceId: "app.lisp" });

    expect(result.ok).toBe(false);
    const diag = result.diagnostics.find((d) => d.severity === "error");
    expect(diag).toBeDefined();
    expect(diag!.message).toContain("Unbound variable: nonexistent-builtin");
    expect(diag!.message).not.toContain("Cannot call nil as function");
    expect(diag!.message).toMatch(/item-prelude\.lisp:7:\d+/);
  });

  test("unbound builtin in a prelude projection hook reports Unbound variable with span", () => {
    const preludeSource = `(type ItemIR {:kind "Item" :name Symbol})
(form (item name)
  "Declare an item."
  :examples ["(item alpha)"]
  :types {:name (Declares Item)}
  :ir ItemIR
  {:kind "Item" :name (missing-helper name)})`;

    const prelude = bootstrapFromSources([{ sourceId: "item-proj.lisp", source: preludeSource }]);
    const result = elaborateProgram("(item alpha)", { prelude, sourceId: "app.lisp" });

    expect(result.ok).toBe(false);
    const diag = result.diagnostics.find((d) => d.severity === "error");
    expect(diag).toBeDefined();
    expect(diag!.message).toContain("Unbound variable: missing-helper");
    expect(diag!.message).not.toContain("Cannot call nil as function");
    expect(diag!.message).toMatch(/item-proj\.lisp:7:\d+/);
  });

  test("Expr with >1 type arguments emits a clear :scope guidance diagnostic", () => {
    const preludeSource = `(type RuleIR {:kind "Rule" :name Symbol :when Syntax})
(form (rule name {:keys [when]})
  "Declare a rule."
  :examples ["(rule check :when true)"]
  :types {:name (Declares Rule) :when (Expr Bool {:actor String})}
  :ir RuleIR
  {:kind "Rule" :name name :when when})`;

    const result = checkPrelude([{ sourceId: "rule.lisp", source: preludeSource }]);

    expect(result.ok).toBe(false);
    const diag = result.diagnostics.find((d) => d.severity === "error");
    expect(diag).toBeDefined();
    expect(diag!.code).toBe("descriptor/form");
    expect(diag!.message).toBe("Expr takes 1 type argument; supply variable bindings via :scope.");
  });

  test("Option-wrapped Expr with >1 type arguments also emits the clear :scope diagnostic", () => {
    const preludeSource = `(type RuleIR {:kind "Rule" :name Symbol :when (Optional Syntax)})
(form (rule name {:keys [when]})
  "Declare a rule."
  :examples ["(rule check)"]
  :types {:name (Declares Rule) :when (Optional (Expr Bool {:actor String}))}
  :ir RuleIR
  {:kind "Rule" :name name :when when})`;

    const result = checkPrelude([{ sourceId: "rule-opt.lisp", source: preludeSource }]);

    expect(result.ok).toBe(false);
    const diag = result.diagnostics.find((d) => d.severity === "error");
    expect(diag).toBeDefined();
    expect(diag!.code).toBe("descriptor/form");
    expect(diag!.message).toBe("Expr takes 1 type argument; supply variable bindings via :scope.");
  });
});
