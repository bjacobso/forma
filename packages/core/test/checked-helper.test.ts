import { Effect } from "effect";
import { expect, test } from "vitest";
import { evaluate } from "../src/Engine.js";
import { parseManyToSExpr } from "../src/Reader.js";
import { lowerProgram, type CoreExpr } from "../src/CoreExpr.js";
import { checkLoweredProgram } from "../src/type/checked-program.js";
import { applyType } from "../src/type/substitution.js";

// Research backend. Closed unary Bool helpers only. Reject every other construct
// instead of falling back to the raw builder translator. Never execute input text.
function compileHelper(source: string) {
  const syntax = Effect.runSync(parseManyToSExpr(source));
  const checked = Effect.runSync(checkLoweredProgram(lowerProgram(syntax), syntax, undefined, {sourceText: source}));
  const [def] = checked.core;
  if (checked.diagnostics.length || checked.core.length !== 1 || def?._tag !== "Def" || def.expr._tag !== "Lam" ||
      def.expr.params.length !== 1 || def.expr.restParam) throw Error("Expected one unary helper");
  const type = applyType(checked.subst, checked.types[0]!);
  if (type._tag !== "TFun" || type.arg._tag !== "TCon" || type.arg.name !== "Bool" ||
      type.effect && type.effect._tag !== "EEmpty") throw Error("Expected a pure Bool input");
  let next = 0;
  function emit(expr: CoreExpr, scope: ReadonlyMap<string, string>): string {
    switch (expr._tag) {
      case "Var": {
        const local = scope.get(expr.name);
        if (!local) throw Error("Free variable");
        return local;
      }
      case "Lit":
        if (expr.lit._tag === "LString" || expr.lit._tag === "LBool") return JSON.stringify(expr.lit.value);
        break;
      case "Let": {
        const inner = new Map(scope);
        const statements = expr.bindings.map(binding => {
          const local = "v" + next++;
          const value = emit(binding.expr, inner);
          inner.set(binding.name, local);
          return `const ${local} = ${value};`;
        });
        return `(() => { ${statements.join(" ")} return ${emit(expr.body, inner)}; })()`;
      }
      case "Record":
        return `({${expr.fields.map(f => {
          if (!f.label.startsWith(":")) throw Error("Expected a keyword field");
          return `[${JSON.stringify(f.label.slice(1))}]: ${emit(f.value, scope)}`;
        }).join(", ")}})`;
      case "If": {
        const condition = checked.nodeTypes.get(expr.cond.id);
        const resolved = condition && applyType(checked.subst, condition);
        if (resolved?._tag !== "TCon" || resolved.name !== "Bool") throw Error("Expected Bool condition");
        return `(${emit(expr.cond, scope)} ? ${emit(expr.then, scope)} : ${emit(expr.else_, scope)})`;
      }
    }
    throw Error("Unsupported Core node " + expr._tag);
  }
  return "(input) => " + emit(def.expr.body, new Map([[def.expr.params[0]!.name, "input"]]));
}

test("checked Core produces the same data as the VM, including lexical shadowing", async () => {
  const source = '(define decide [flag] (let [label (if flag "yes" "no") flag false] {:outcome label :enabled flag}))';
  const code = compileHelper(source);
  const make = Function("return " + code)();
  for (const input of [true, false]) {
    const result = await evaluate({source: source + " (decide " + input + ")"});
    expect(result.diagnostics).toEqual([]);
    if (!(result.value instanceof Map)) throw Error("Expected a Forma record");
    expect(make(input)).toStrictEqual(Object.fromEntries([...result.value].map(([k,v]) => [k.slice(1), v])));
  }
});

test("the experimental backend refuses unchecked, polymorphic and unsupported helpers", () => {
  expect(() => compileHelper("(define bad [x] (if x true 1))")).toThrow();
  expect(() => compileHelper("(define id [x] x)")).toThrow(/Bool/);
  expect(() => compileHelper('(define f [x] (if x (str x) "no"))')).toThrow(/Unsupported Core/);
});
