import { Effect } from "effect";
import type { CoreExpr } from "../type/core-expr.js";
import { lower } from "../type/lower-core.js";
import { checkLoweredProgram } from "../type/checked-program.js";
import { applyType } from "../type/substitution.js";
import { head, list, name, sym, vector } from "../surface/effect.js";
import type { SExpr } from "../reader/types.js";
import type { HelperFunctionDef, FormBuilderLoweringAdapter } from "./ir-lowering.js";

export class CheckedHelperError extends Error {
  constructor(message: string, readonly expression: SExpr, readonly path: readonly string[]) {
    super(message);
  }
}

/** Prepare only the explicitly selected closure. Never resolve a shadowed name as a global call. */
function prepare(
  helper: HelperFunctionDef,
  adapters: Readonly<Record<string, FormBuilderLoweringAdapter>> | undefined,
  definitions: ReadonlyMap<string, HelperFunctionDef>,
  visit: (dependency: HelperFunctionDef) => void,
  expressions: SExpr[],
) {
  const {body, fixedParams} = helper;
  const params = fixedParams.map(p => name(p));
  if (helper.restParam || !params.length || new Set(params).size !== params.length ||
      params.some(p => !p || p === "_" || p.startsWith(":"))) throw Error("expected distinct fixed symbol parameters");

  // Reject information loss before lowering (e.g. computed map keys). In
  // particular, never take over a call for which the caller supplied an adapter.
  function validate(e: SExpr, scope: ReadonlySet<string>): void {
    expressions.push(e);
    if (e._tag === "Map") {
      for (const [k,v] of e.pairs) {
        if (k._tag !== "Sym" || !k.name.startsWith(":") || /^:\d+$/.test(k.name)) {
          throw Error("expected nonnumeric keyword fields");
        }
        validate(v, scope);
      }
    } else if (e._tag === "List") {
      const op = head(e);
      if (!op || scope.has(op) || (adapters && Object.hasOwn(adapters, op))) {
        throw Error("unsupported or overridden call " + op);
      }
      const dependency = definitions.get(op);
      const builtin = ["let", "if", "str"].includes(op);
      if (builtin ? dependency : !dependency?.checked || op === "__vector") {
        throw Error("unsupported or overridden call " + op);
      }
      if (dependency) {
        if (dependency.fixedParams.length !== e.items.length - 1) throw Error("wrong arity for " + op);
        visit(dependency);
      }
      if (op === "let") {
        if (e.items[1]?._tag !== "Vector" || e.items.length !== 3) throw Error("expected simple let bindings");
        const inner = new Set(scope);
        const bindings = e.items[1].items;
        for (let i = 0; i < bindings.length; i += 2) {
          const key = bindings[i], value = bindings[i+1];
          if (key?._tag !== "Sym" || !value) throw Error("expected simple let bindings");
          validate(value, inner);
          inner.add(key.name);
        }
        validate(e.items[2]!, inner);
      } else e.items.slice(1).forEach(arg => validate(arg, scope));
    } else if (e._tag === "Vector") e.items.forEach(arg => validate(arg, scope));
    else if (!["Sym","Str","Bool"].includes(e._tag)) throw Error("unsupported literal " + e._tag);
  }
  validate(body, new Set(params.filter(p => p !== undefined)));
  const fn = list(body, [sym(body, "fn"), vector(body, fixedParams), body]);
  return list(body, [sym(body, "define"), sym(body, helper.name), fn]);
}

export function emitCheckedHelpers(
  root: HelperFunctionDef,
  adapters: Readonly<Record<string, FormBuilderLoweringAdapter>> | undefined,
  definitions: ReadonlyMap<string, HelperFunctionDef>,
  existing: ReadonlyMap<string, string>,
  used?: Set<string>,
) {
  const names = new Map<string, string>();
  const group: { helper: HelperFunctionDef; path: string[]; syntax: SExpr; expressions: SExpr[] }[] = [];
  let next = existing.size;
  function collect(helper: HelperFunctionDef, parents: string[]) {
    const path = [...parents, helper.name];
    if (parents.includes(helper.name)) throw new CheckedHelperError("recursive call", helper.body, parents);
    if (names.has(helper.name)) return;
    used?.add(helper.name);
    const expressions: SExpr[] = [];
    try {
      const syntax = prepare(helper, adapters, definitions, dep => collect(dep, path), expressions);
      names.set(helper.name, existing.get(helper.name) ?? "__formaCore" + next++);
      group.push({helper, path, syntax, expressions});
    } catch (error) {
      if (error instanceof CheckedHelperError) throw error;
      throw new CheckedHelperError(String(error), expressions.at(-1) ?? helper.body, path);
    }
  }
  collect(root, []);
  const syntax = group.map(item => item.syntax);
  const result = Effect.runSync(Effect.result(checkLoweredProgram(syntax.map(lower), syntax, undefined, {})));
  if (result._tag === "Failure") {
    const span = result.failure.origin?.span;
    for (const {expressions, path} of group) {
      const expr = expressions.find(({loc}) => loc.sourceId === span?.sourceId &&
        loc.start === span?.start && loc.end === span.end);
      if (!expr) continue;
      // Inference points at the argument. Include its enclosing callee in the diagnostic.
      const call = expressions.findLast(e => e._tag === "List" && names.has(head(e) ?? "") &&
        e.loc.start <= expr.loc.start && e.loc.end >= expr.loc.end);
      throw new CheckedHelperError(result.failure.message, expr, call ? [...path, head(call)!] : path);
    }
    throw result.failure;
  }
  const checked = result.success;
  if (checked.diagnostics.length) throw Error(checked.diagnostics[0]!.message);
  return group.flatMap(({helper, path}, i) => {
    if (existing.has(helper.name)) return [];
    const def = checked.core[i]!;
    if (def._tag !== "Def" || def.expr._tag !== "Lam") throw Error("expected a function definition");
    const identifier = names.get(helper.name)!;
    try {
      return [{name: helper.name, identifier, ...emitFunction(def.expr, identifier, names, checked, i)}];
    } catch (error) {
      throw new CheckedHelperError(String(error), helper.body, path);
    }
  });
}

function emitFunction(
  lambda: Extract<CoreExpr, {_tag: "Lam"}>,
  identifier: string,
  names: ReadonlyMap<string, string>,
  checked: Effect.Success<ReturnType<typeof checkLoweredProgram>>,
  index: number,
) {
  const types: string[] = [];
  let type = applyType(checked.subst, checked.types[index]!);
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
        const callee = names.get(expr.fn.name);
        if (callee) return `${callee}(${expr.args.map(a => emit(a, scope)).join(", ")})`;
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
