import { Effect } from "effect";
import type { CoreExpr } from "../type/core-expr.js";
import { lower } from "../type/lower-core.js";
import { checkLoweredProgram } from "../type/checked-program.js";
import { applyType } from "../type/substitution.js";
import { head, list, name, sym, vector } from "../surface/effect.js";
import type { SExpr } from "../reader/types.js";
import type { HelperFunctionDef, FormBuilderLoweringAdapter } from "./ir-lowering.js";

/** Closed, fixed-arity data constructors. No macro expansion or consumer code execution. */
export function emitCheckedHelper(
  helper: HelperFunctionDef,
  identifier: string,
  adapters: Readonly<Record<string, FormBuilderLoweringAdapter>> | undefined,
  definitions: ReadonlyMap<string, HelperFunctionDef>,
) {
  const {body, fixedParams} = helper;
  const params = fixedParams.map(p => name(p));
  if (helper.restParam || !params.length || new Set(params).size !== params.length ||
      params.some(p => !p || p === "_" || p.startsWith(":"))) throw Error("expected distinct fixed symbol parameters");

  // Reject information loss before lowering (e.g. computed map keys). In
  // particular, never take over a call for which the caller supplied an adapter.
  function validate(e: SExpr): void {
    if (e._tag === "Map") {
      for (const [k,v] of e.pairs) {
        if (k._tag !== "Sym" || !k.name.startsWith(":") || /^:\d+$/.test(k.name)) {
          throw Error("expected nonnumeric keyword fields");
        }
        validate(v);
      }
    } else if (e._tag === "List") {
      const op = head(e);
      if (!op || !["let", "if", "str"].includes(op) || definitions.has(op) || (adapters && Object.hasOwn(adapters, op))) {
        throw Error("unsupported or overridden call " + op);
      }
      if (op === "let" && (e.items[1]?._tag !== "Vector" || e.items.length !== 3 ||
          e.items[1].items.some((p,i) => i % 2 === 0 && p._tag !== "Sym"))) throw Error("expected simple let bindings");
      e.items.slice(1).forEach(validate);
    } else if (e._tag === "Vector") e.items.forEach(validate);
    else if (!["Sym","Str","Bool"].includes(e._tag)) throw Error("unsupported literal " + e._tag);
  }
  validate(body);
  const syntax = list(body, [sym(body, "fn"), vector(body, fixedParams), body]);
  const lambda = lower(syntax);
  if (lambda._tag !== "Lam") throw Error("expected a lambda");
  const checked = Effect.runSync(checkLoweredProgram([lambda], [syntax], undefined, {}));
  if (checked.diagnostics.length) throw Error(checked.diagnostics[0]!.message);
  const types: string[] = [];
  let type = applyType(checked.subst, checked.types[0]!);
  for (const _ of lambda.params) {
    if (type._tag !== "TFun" || type.rest || (type.effect && type.effect._tag !== "EEmpty")) throw Error("expected a pure function");
    const arg = type.arg;
    if (arg._tag === "TCon" && arg.name === "Bool") types.push("boolean");
    else if (arg._tag === "TVar" || (arg._tag === "TCon" && arg.name === "Unknown")) types.push("");
    else throw Error("unsupported inferred parameter type");
    type = type.res;
  }

  let usesStr = false;
  let next = 0;
  function emit(expr: CoreExpr, scope: ReadonlyMap<string, string>): string {
    switch (expr._tag) {
      case "Var": {
        const local = scope.get(expr.name);
        if (!local) throw Error("free variable " + expr.name);
        return local;
      }
      case "Lit":
        // A const assertion on the caller's record cannot undo return-type widening.
        if (expr.lit._tag === "LString" || expr.lit._tag === "LBool") return `(${JSON.stringify(expr.lit.value)} as const)`;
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
        return `({${expr.fields.map(f => `[${JSON.stringify(f.label.slice(1))}]: ${emit(f.value, scope)}`).join(", ")}} as const)`;
      case "If": {
        const condition = checked.nodeTypes.get(expr.cond.id);
        const resolved = condition && applyType(checked.subst, condition);
        if (resolved?._tag !== "TCon" || resolved.name !== "Bool") throw Error("expected Bool condition");
        return `(${emit(expr.cond, scope)} ? ${emit(expr.then, scope)} : ${emit(expr.else_, scope)})`;
      }
      case "App": {
        if (expr.fn._tag !== "Var" || scope.has(expr.fn.name)) break;
        if (expr.fn.name === "__vector" && !expr.args.length) return "([] as const)";
        if (expr.fn.name === "str") {
          usesStr = true;
          return `__formaStr(${expr.args.map(a => emit(a, scope)).join(", ")})`;
        }
        break;
      }
    }
    throw Error("unsupported Core node " + expr._tag);
  }
  const result = emit(lambda.body, new Map(lambda.params.map((p,i) => [p.name, "p" + i])));
  const generics = types.map((t,i) => "const T" + i + (t ? " extends " + t : ""));
  const args = types.map((_,i) => `p${i}: T${i}`);
  const code = `function ${identifier}<${generics.join(", ")}>(${args.join(", ")}) { return ${result}; }`;
  return { code, usesStr };
}
