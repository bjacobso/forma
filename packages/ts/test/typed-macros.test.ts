import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { AnalysisWorkspace } from "../src/analysis/workspace.js";
import { analyzeLsp } from "../src/LSP.js";
import { checkEffectForms, inferSource, inferSourceStr } from "../src/type/index.js";
import { parseManyToSExpr } from "../src/reader/index.js";

const excerpt = (source: string, span: { readonly start: number; readonly end: number } | undefined) =>
  span === undefined ? undefined : source.slice(span.start, span.end);

describe("typed macros (Expr T signatures & staged quasiquote checking)", () => {
  describe("backward compatibility", () => {
    it("keeps untyped macros without a signature working identically", () => {
      const source = `
        (macro (my-unless test body)
          \`(if ~test nil ~body))
        (my-unless false 42)
      `;
      const result = Effect.runSync(analyzeLsp(source));
      expect(result.success).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it("still rejects orphan signatures with no matching define or macro", () => {
      const source = `(: orphan (-> Int Int))`;
      const result = Effect.runSync(Effect.result(inferSource(source)));
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.message).toContain("has no matching definition");
      }
    });
  });

  describe("monomorphic and polymorphic Expr signatures", () => {
    it("accepts a well-typed monomorphic macro with zero call sites", () => {
      const source = `
        (: inc-expr (-> (Expr Int) (Expr Int)))
        (macro (inc-expr x)
          \`(+ ~x 1))
      `;
      const result = Effect.runSync(analyzeLsp(source));
      expect(result.success).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it("accepts a well-typed polymorphic macro (: when-opt (-> (Expr Bool) (Expr a) (Expr (Option a))))", () => {
      const source = `
        (: when-opt (-> (Expr Bool) (Expr a) (Expr (Option a))))
        (macro (when-opt test body)
          \`(if ~test (Some ~body) None))
        (when-opt true 42)
      `;
      const inferred = Effect.runSync(inferSourceStr(source));
      expect(inferred).toBe("Option<Int>");

      const lsp = Effect.runSync(analyzeLsp(source));
      expect(lsp.success).toBe(true);
      expect(lsp.errors).toHaveLength(0);
    });

    it("accepts a typed macro that introduces local let bindings and lambdas", () => {
      const source = `
        (: make-adder (-> (Expr Int) (Expr (-> Int Int))))
        (macro (make-adder k)
          \`(let [step ~k]
             (fn [x] (+ x step))))
        ((make-adder 5) 10)
      `;
      const inferred = Effect.runSync(inferSourceStr(source));
      expect(inferred).toBe("Int");
    });

    it("accepts a typed macro referencing a preceding top-level helper definition", () => {
      const source = `
        (: double (-> Int Int))
        (define double (fn [n] (+ n n)))

        (: doubled (-> (Expr Int) (Expr Int)))
        (macro (doubled x)
          \`(double ~x))

        (doubled 21)
      `;
      const inferred = Effect.runSync(inferSourceStr(source));
      expect(inferred).toBe("Int");
    });

    it("supports meta-level if/let/do/var bodies returning Expr", () => {
      const source = `
        (: id-expr (-> (Expr a) (Expr a)))
        (macro (id-expr x) x)

        (: wrap-let (-> (Expr Int) (Expr Int)))
        (macro (wrap-let x)
          (let [inc \`(+ ~x 1)]
            \`(* ~inc 2)))

        (wrap-let (id-expr 3))
      `;
      const inferred = Effect.runSync(inferSourceStr(source));
      expect(inferred).toBe("Int");
    });
  });

  describe("definition-time error detection (zero call sites)", () => {
    it("rejects an ill-typed macro body at definition time with zero call sites", () => {
      const source = `
        (: bad (-> (Expr Bool) (Expr Int)))
        (macro (bad b)
          \`(+ ~b 1))
      `;
      const lsp = Effect.runSync(analyzeLsp(source));
      expect(lsp.success).toBe(false);
      expect(lsp.errors.length).toBeGreaterThan(0);
      expect(excerpt(source, lsp.errors[0]?.span)).toBe("~b");
      expect(lsp.errors[0]?.related?.[0]?.message).toContain("Expected type declared here");

      const direct = Effect.runSync(Effect.result(inferSource(source)));
      expect(direct._tag).toBe("Failure");
    });

    it("rejects polymorphic type variable misuse (rigid skolem checking)", () => {
      const source = `
        (: bad-poly (-> (Expr a) (Expr Int)))
        (macro (bad-poly x)
          \`(+ ~x 1))
      `;
      const lsp = Effect.runSync(analyzeLsp(source));
      expect(lsp.success).toBe(false);
      expect(excerpt(source, lsp.errors[0]?.span)).toBe("~x");
    });

    it("rejects returning the wrong polymorphic type variable", () => {
      const source = `
        (: bad-swap (-> (Expr a) (Expr b)))
        (macro (bad-swap x)
          \`~x)
      `;
      const lsp = Effect.runSync(analyzeLsp(source));
      expect(lsp.success).toBe(false);
      expect(lsp.errors[0]?.message).toMatch(/a|b/);
    });

    it("rejects unquoting a non-Expr macro parameter", () => {
      const source = `
        (: bad-unquote (-> Bool (Expr Int)))
        (macro (bad-unquote flag)
          \`(+ ~flag 1))
      `;
      const lsp = Effect.runSync(analyzeLsp(source));
      expect(lsp.success).toBe(false);
      expect(lsp.errors[0]?.message).toContain("Cannot unquote 'flag'");
      expect(excerpt(source, lsp.errors[0]?.span)).toBe("~flag");
    });

    it("rejects unquoting an unbound macro parameter", () => {
      const source = `
        (: bad-unbound (-> (Expr Int) (Expr Int)))
        (macro (bad-unbound x)
          \`(+ ~missing 1))
      `;
      const lsp = Effect.runSync(analyzeLsp(source));
      expect(lsp.success).toBe(false);
      expect(lsp.errors[0]?.message).toContain("Unbound macro parameter 'missing'");
      expect(excerpt(source, lsp.errors[0]?.span)).toBe("~missing");
    });

    it("rejects unquoting a literal non-Expr value", () => {
      const source = `
        (: bad-lit-unquote (-> (Expr Int) (Expr Int)))
        (macro (bad-lit-unquote x)
          \`(+ ~x ~42))
      `;
      const lsp = Effect.runSync(analyzeLsp(source));
      expect(lsp.success).toBe(false);
      expect(lsp.errors[0]?.message).toContain("non-Expr");
      expect(excerpt(source, lsp.errors[0]?.span)).toBe("~42");
    });

    it("rejects parameter arity mismatch between signature and macro definition", () => {
      const source = `
        (: bad-arity (-> (Expr Int) (Expr Int) (Expr Int)))
        (macro (bad-arity x)
          \`(+ ~x 1))
      `;
      const lsp = Effect.runSync(analyzeLsp(source));
      expect(lsp.success).toBe(false);
      expect(lsp.errors[0]?.message).toContain("declares 1 parameter(s), but its signature has 2");
    });

    it("rejects (Expr ...) with wrong type-constructor arity", () => {
      const source = `
        (: bad-expr-arity (-> (Expr Int Bool) (Expr Int)))
        (macro (bad-expr-arity x) \`1)
      `;
      const lsp = Effect.runSync(analyzeLsp(source));
      expect(lsp.success).toBe(false);
      expect(lsp.errors[0]?.message).toContain("Expr expects 1 type argument");
    });
  });

  describe("Effect-typed macros", () => {
    it("accepts an Effect-polymorphic typed macro with matching error and requirement sets", () => {
      const source = `
        (error AuditDown {:reason String})
        (service Audit
          (: log (-> String (Effect Unit [AuditDown] []))))
        (: with-audit (-> (Expr (Effect a [e] [r])) (Expr (Effect a [e AuditDown] [r Audit.log]))))
        (macro (with-audit body)
          \`(do!
             [_ (Audit.log "running")]
             ~body))
      `;
      const exprs = Effect.runSync(parseManyToSExpr(source));
      const checked = checkEffectForms(exprs, source);
      expect(checked.ok).toBe(true);
      expect(checked.diagnostics).toHaveLength(0);
    });

    it("rejects an Effect-polymorphic typed macro that omits a raised error from its signature", () => {
      const source = `
        (error AuditDown {:reason String})
        (service Audit
          (: log (-> String (Effect Unit [AuditDown] []))))
        (: with-audit-bad (-> (Expr (Effect a [e] [r])) (Expr (Effect a [e] [r Audit.log]))))
        (macro (with-audit-bad body)
          \`(do!
             [_ (Audit.log "running")]
             ~body))
      `;
      const exprs = Effect.runSync(parseManyToSExpr(source));
      const checked = checkEffectForms(exprs, source);
      expect(checked.ok).toBe(false);
      expect(checked.diagnostics.some((d) => d.code === "mechanics/undeclared-error")).toBe(true);
    });
  });

  describe("editor / hover inspection inside quasiquote templates", () => {
    it("records inferred object-level types for nodes inside quasiquote templates", () => {
      const source = `(: when-opt (-> (Expr Bool) (Expr a) (Expr (Option a))))
(macro (when-opt test body)
  \`(if ~test (Some ~body) None))`;

      const workspace = new AnalysisWorkspace();
      workspace.setDocument("doc.lisp", source);
      const analysis = workspace.analysis("doc.lisp");
      expect(analysis.diagnostics).toHaveLength(0);

      const someOffset = source.indexOf("(Some ~body)") + 1;
      const someBodySpan = analysis.typedSpans.find(
        (s) => source.slice(s.start, s.end) === "(Some ~body)",
      );
      expect(someBodySpan?.type).toBe("Option<a>");

      const testOffset = source.indexOf("~test") + 1;
      expect(workspace.typeAt("doc.lisp", testOffset)?.type).toBe("Bool");

      const bodyOffset = source.indexOf("~body") + 1;
      expect(workspace.typeAt("doc.lisp", bodyOffset)?.type).toBe("a");

      const hover = workspace.hover("doc.lisp", someOffset);
      expect(hover?.markdown).toBeDefined();
    });
  });
});
