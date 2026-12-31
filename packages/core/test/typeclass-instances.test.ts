import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import { Analysis, Engine, LSP, Session } from "../src/index.js";

describe("typeclass instance coherence", () => {
  test.each([
    ["a Int", "String b", true], // Neither head alone matches the other.
    ["a a", "Int String", false],
    ["a a", "(List b) b", false], // Would require b = List<b>.
    ["(List Int) String", "(List a) String", true],
    ["(-> Int Int) Bool", "(-> String Int) Bool", false],
    ["String Int", "Str Int", true],
  ] as const)("checks all arguments of C %s and C %s together", (first, second, overlaps) => {
    const source = [
      "(typeclass (C a b) (: test-c (-> a b Bool)))",
      `(instance (C ${first}) (define test-c [x y] true))`,
      `(instance (C ${second}) (define test-c [x y] false))`,
    ].join("\n");
    expect(Engine.typecheck({ source }).diagnostics.map(d => d.code)).toEqual(
      overlaps ? ["typecheck/overlapping-instance"] : [],
    );
  });

  test("rejects a repeated higher-kinded constructor", () => {
    const instance = "(instance (Functor List) (define fmap [f xs] (map f xs)))";
    const source = [
      "(typeclass (Functor (f : (-> * *))) (: fmap (-> (-> a b) (f a) (f b))))",
      instance, instance,
    ].join("\n");
    expect(Engine.typecheck({ source }).diagnostics).toMatchObject([{
      code: "typecheck/overlapping-instance",
      message: "Instance Functor List overlaps with earlier instance Functor List",
    }]);
  });
});

describe("typeclass ground constraint discharge", () => {
  test("rejects a ground class constraint when no instances exist at all", () => {
    const source = "(typeclass (Show a) (: show (-> a String)))\n(show 42)";
    const result = Engine.typecheck({ source, sourceId: "test/no-instance.lisp" });
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      code: "typecheck/missing-instance",
      severity: "error",
      message: "No instance found for Show Int",
      span: {
        sourceId: "test/no-instance.lisp",
        startOffset: 45,
        endOffset: 49,
        startLine: 2,
        startColumn: 2,
      },
    });
  });

  test("produces the same diagnostic with an empty registry as with a non-empty registry", () => {
    const empty = Engine.typecheck({
      source: "(typeclass (Show a) (: show (-> a String)))\n(show 42)",
    });
    const nonEmpty = Engine.typecheck({
      source: [
        "(typeclass (Show a) (: show (-> a String)))",
        "(instance (Show String) (define show [x] x))",
        "(show 42)",
      ].join("\n"),
    });
    expect(empty.diagnostics).toHaveLength(1);
    expect(nonEmpty.diagnostics).toHaveLength(1);
    expect(empty.diagnostics[0]!.code).toBe("typecheck/missing-instance");
    expect(empty.diagnostics[0]!.code).toBe(nonEmpty.diagnostics[0]!.code);
    expect(empty.diagnostics[0]!.message).toBe("No instance found for Show Int");
    expect(empty.diagnostics[0]!.message).toBe(nonEmpty.diagnostics[0]!.message);
  });

  test("generalizes constrained polymorphic definitions with no instances in scope", () => {
    const sources = [
      "(typeclass (Show a) (: show (-> a String)))\n(define show-it [x] (show x))\nnil",
      [
        "(typeclass (Show a) (: show (-> a String)))",
        "(define show-it [x] (show x))",
        '(define show-pair [x y] (str (show-it x) ", " (show-it y)))',
        "nil",
      ].join("\n"),
      [
        "(typeclass (Show a) (: show (-> a String)))",
        "(define show-wrapped [x] (show [x]))",
        "nil",
      ].join("\n"),
      [
        "(typeclass (Show a) (: show (-> a String)))",
        '(let [f (fn [x] (show x))] "ok")',
      ].join("\n"),
    ];

    for (const source of sources) {
      const result = Engine.typecheck({ source });
      expect(result.diagnostics, source).toEqual([]);
    }
  });

  test("rejects calling a polymorphic constrained function at a concrete type with no instance", () => {
    const source = [
      "(typeclass (Show a) (: show (-> a String)))",
      "(define show-it [x] (show x))",
      "(show-it 42)",
    ].join("\n");
    const result = Engine.typecheck({ source, sourceId: "test/poly-call.lisp" });
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      code: "typecheck/missing-instance",
      message: "No instance found for Show Int",
      span: { sourceId: "test/poly-call.lisp", startLine: 3, startColumn: 2 },
    });
  });

  test("rejects a ground method call inside an otherwise polymorphic definition", () => {
    const source = [
      "(typeclass (Show a) (: show (-> a String)))",
      "(define ignore-and-show [x] (show 42))",
      "nil",
    ].join("\n");
    const result = Engine.typecheck({ source, sourceId: "test/ground-in-poly.lisp" });
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      code: "typecheck/missing-instance",
      message: "No instance found for Show Int",
      span: { sourceId: "test/ground-in-poly.lisp", startLine: 2, startColumn: 30 },
    });
  });

  test("enforces superclass obligations when discharging constraints", () => {
    const missingSuper = [
      "(typeclass (Eq a) (: eq (-> a a Bool)))",
      "(typeclass (Ord a) :extends [(Eq a)]",
      "  (: compare (-> a a Float)))",
      "(instance (Ord Int)",
      "  (define compare [a b] 0.0))",
      "(compare 1 2)",
    ].join("\n");
    const failRes = Engine.typecheck({ source: missingSuper, sourceId: "test/super.lisp" });
    expect(failRes.diagnostics).toHaveLength(1);
    expect(failRes.diagnostics[0]).toMatchObject({
      code: "typecheck/missing-instance",
      message: "No instance found for Eq Int",
      span: { sourceId: "test/super.lisp", startLine: 6, startColumn: 2 },
    });

    // Both declaration orders succeed once superclass instance is present.
    const eqAfterOrd = [
      "(typeclass (Eq a) (: eq (-> a a Bool)))",
      "(typeclass (Ord a) :extends [(Eq a)]",
      "  (: compare (-> a a Float)))",
      "(instance (Ord Int)",
      "  (define compare [a b] 0.0))",
      "(instance (Eq Int)",
      "  (define eq [a b] (= a b)))",
      "(compare 1 2)",
    ].join("\n");
    const okRes = Engine.typecheck({ source: eqAfterOrd });
    expect(okRes.diagnostics).toEqual([]);
    expect(okRes.display).toBe("Float");

    // Transitive superclass obligations: C :extends [B], B :extends [A].
    const transitiveMissing = [
      "(typeclass (A a) (: a-op (-> a Int)))",
      "(typeclass (B a) :extends [(A a)] (: b-op (-> a Int)))",
      "(typeclass (C a) :extends [(B a)] (: c-op (-> a Int)))",
      "(instance (B Int) (define b-op [x] x))",
      "(instance (C Int) (define c-op [x] x))",
      "(c-op 1)",
    ].join("\n");
    const transitiveRes = Engine.typecheck({ source: transitiveMissing });
    expect(transitiveRes.diagnostics).toHaveLength(1);
    expect(transitiveRes.diagnostics[0]).toMatchObject({
      code: "typecheck/missing-instance",
      message: "No instance found for A Int",
    });
  });

  test("enforces conditional instance contexts and higher-kinded instances", () => {
    const missingElem = [
      "(typeclass (Eq a) (: eq (-> a a Bool)))",
      "(instance [(Eq a)] (Eq (List a))",
      "  (define eq [xs ys] (= xs ys)))",
      "(eq [1] [2])",
    ].join("\n");
    const missingElemRes = Engine.typecheck({ source: missingElem });
    expect(missingElemRes.diagnostics).toHaveLength(1);
    expect(missingElemRes.diagnostics[0]).toMatchObject({
      code: "typecheck/missing-instance",
      message: "No instance found for Eq Int",
    });

    const withElem = [
      "(typeclass (Eq a) (: eq (-> a a Bool)))",
      "(instance (Eq Int)",
      "  (define eq [a b] (= a b)))",
      "(instance [(Eq a)] (Eq (List a))",
      "  (define eq [xs ys] (= xs ys)))",
      "(eq [1] [2])",
    ].join("\n");
    expect(Engine.typecheck({ source: withElem }).diagnostics).toEqual([]);

    const missingHkt = [
      "(typeclass (Functor (f : (-> * *))) (: fmap (-> (-> a b) (f a) (f b))))",
      "(fmap (fn [x] (+ x 1)) [1 2 3])",
    ].join("\n");
    const hktRes = Engine.typecheck({ source: missingHkt });
    expect(hktRes.diagnostics).toHaveLength(1);
    expect(hktRes.diagnostics[0]).toMatchObject({
      code: "typecheck/missing-instance",
      message: "No instance found for Functor List",
    });
  });

  test("REPL rejects concrete calls before instance definition and accepts them once defined", () => {
    const session = Session.openSession({ id: "test-typeclass-repl" });

    const commit = (id: string, source: string) => {
      const checked = Engine.checkReplSubmission(session, id, source, {});
      expect(checked.diagnostics, source).toEqual([]);
      session.scope = {
        ...session.scope,
        typeEnv: checked.typeEnv,
        inferenceState: checked.inferenceState,
      };
      return checked;
    };

    // 1. Declare typeclass without instances.
    commit("repl-1", "(typeclass (Show a) (: show (-> a String)))");
    // 2. Define a constrained polymorphic function without instances.
    commit("repl-2", "(define show-it [x] (show x))");

    // 3. Concrete calls before any instance fail with typecheck/missing-instance.
    const beforeDirect = Engine.checkReplSubmission(session, "repl-3", "(show 42)", {});
    expect(beforeDirect.diagnostics).toHaveLength(1);
    expect(beforeDirect.diagnostics[0]).toMatchObject({
      code: "typecheck/missing-instance",
      message: "No instance found for Show Int",
    });

    const beforePoly = Engine.checkReplSubmission(session, "repl-4", "(show-it 42)", {});
    expect(beforePoly.diagnostics).toHaveLength(1);
    expect(beforePoly.diagnostics[0]).toMatchObject({
      code: "typecheck/missing-instance",
      message: "No instance found for Show Int",
    });

    // 4. Define the instance in a subsequent REPL cell.
    commit("repl-5", "(instance (Show Int) (define show [x] (str x)))");

    // 5. Concrete calls now succeed using the retained instance registry.
    const afterDirect = commit("repl-6", "(show 42)");
    expect(afterDirect.display).toBe("String");
    const afterPoly = commit("repl-7", "(show-it 42)");
    expect(afterPoly.display).toBe("String");

    // 6. Still rejects types without an instance.
    const missingStr = Engine.checkReplSubmission(session, "repl-8", '(show "hi")', {});
    expect(missingStr.diagnostics).toHaveLength(1);
    expect(missingStr.diagnostics[0]).toMatchObject({
      code: "typecheck/missing-instance",
      message: "No instance found for Show String",
    });

    // Replacement is by head, even when node IDs repeat across cells.
    const replaced = commit("repl-9", '(instance (Show Int) (define show [x] "updated"))');
    expect(replaced.inferenceState?.instanceRegistry.get("Show")).toMatchObject([
      { span: { sourceId: "repl-9" } },
    ]);
    commit("repl-10", '(instance (Show (List a)) (define show [xs] "list"))');
    const renamed = commit("repl-11", '(instance (Show (List b)) (define show [xs] "new list"))');
    expect(renamed.inferenceState?.instanceRegistry.get("Show")).toHaveLength(2);
    const specialized = '(instance (Show (List Int)) (define show [xs] "ints"))';
    expect(Engine.checkReplSubmission(session, "repl-12", specialized, {}).diagnostics).toMatchObject([{
      code: "typecheck/overlapping-instance",
      related: [{ span: { sourceId: "repl-11" } }],
    }]);
  });

  test("prelude instances are visible to session sources", () => {
    const prelude = [
      "(typeclass (Show a) (: show (-> a String)))",
      "(instance (Show Int) (define show [x] (str x)))",
    ].join("\n");
    const { scope } = Analysis.buildPreludeScopes(
      [{ sourceId: "prelude.lisp", text: prelude }],
      undefined,
    );
    const session = Session.openSession({ id: "test-prelude-instance" });
    session.rememberSource({ id: "prelude.lisp", text: prelude, kind: "prelude" });
    session.scope = scope;

    const collision = '(instance (Show Int) (define show [x] "replacement"))';
    expect(Engine.checkReplSubmission(session, "repl-1", collision, {}).diagnostics).toMatchObject([{
      code: "typecheck/overlapping-instance",
      related: [{ span: { sourceId: "prelude.lisp" } }],
    }]);

    const ok = Engine.typecheck({ session, source: "(show 42)", sourceId: "main.lisp" });
    expect(ok.diagnostics).toEqual([]);
    expect(ok.display).toBe("String");

    const bad = Engine.typecheck({ session, source: '(show "hi")', sourceId: "main.lisp" });
    expect(bad.diagnostics).toHaveLength(1);
    expect(bad.diagnostics[0]).toMatchObject({
      code: "typecheck/missing-instance",
      message: "No instance found for Show String",
    });
  });

  test("editor analysis reports multiple missing instances in one document", () => {
    const source = [
      "(typeclass (Show a) (: show (-> a String)))",
      "(define a (show 42))",
      '(define b (show "hi"))',
    ].join("\n");
    const result = Effect.runSync(LSP.analyzeLsp(source, { sourceId: "editor.lisp" }));
    expect(result.success).toBe(false);
    expect(result.errors.map((e) => [e.diagnosticCode, e.message])).toEqual([
      ["typecheck/missing-instance", "No instance found for Show Int"],
      ["typecheck/missing-instance", "No instance found for Show String"],
    ]);
  });
});
