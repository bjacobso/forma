import { Effect } from "effect";
import type { CoreExpr } from "../type/core-expr.js";
import { lower } from "../type/lower-core.js";
import { checkLoweredProgram } from "../type/checked-program.js";
import { applyType } from "../type/substitution.js";
import { lowerEntryFold, projectionScheme } from "./entry-fold.js";
import { head, list, name, sym, vector } from "../surface/effect.js";
import type { SExpr } from "../reader/types.js";
import type { HelperFunctionDef, FormBuilderLoweringAdapter, RecursiveHelperEmissionState } from "./ir-lowering.js";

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
  foldInputs: Map<string, number>,
  inputs?: ReadonlyMap<string, SExpr>,
) {
  const {body, fixedParams} = helper;
  const params = fixedParams.map(p => name(p));
  if (helper.restParam || !params.length || new Set(params).size !== params.length ||
      params.some(p => !p || p === "_" || p.startsWith(":"))) throw Error("expected distinct fixed symbol parameters");

  // Reject information loss before lowering (e.g. computed map keys). In
  // particular, never take over a call for which the caller supplied an adapter.
  function validate(e: SExpr, scope: ReadonlySet<string>): SExpr {
    expressions.push(e);
    if (e._tag === "Map") {
      return {...e, pairs: e.pairs.map(([k,v]) => {
        if (k._tag !== "Sym" || !k.name.startsWith(":") || /^:\d+$/.test(k.name)) {
          throw Error("expected nonnumeric keyword fields");
        }
        return [k, validate(v, scope)] as const;
      })};
    } else if (e._tag === "List") {
      const op = head(e);
      if (!op || scope.has(op) || (adapters && Object.hasOwn(adapters, op))) {
        throw Error("unsupported or overridden call " + op);
      }
      const dependency = definitions.get(op);
      const builtin = ["let", "if", "str", "nil?", "keyword/name"].includes(op);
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
        const bindings = [...e.items[1].items];
        for (let i = 0; i < bindings.length; i += 2) {
          const key = bindings[i], value = bindings[i+1];
          if (key?._tag !== "Sym" || !value) throw Error("expected simple let bindings");
          bindings[i+1] = validate(value, inner);
          inner.add(key.name);
        }
        return list(e, [e.items[0]!, vector(e.items[1], bindings), validate(e.items[2]!, inner)]);
      }
      const args = e.items.slice(1).map((arg, i) => {
        const value = validate(arg, scope);
        // Only a literal at the validated fold source can take this view.
        return dependency && foldInputs.get(op) === i && value._tag === "Map"
          ? list(arg, [sym(arg, "@recordEntries"), value]) : value;
      });
      return list(e, [e.items[0]!, ...args]);
    }
    if (e._tag === "Vector") return vector(e, e.items.map(arg => validate(arg, scope)));
    if (!["Sym","Str","Bool"].includes(e._tag)) throw Error("unsupported literal " + e._tag);
    return e;
  }
  const scope = new Set(params.filter(p => p !== undefined));
  const fold = lowerEntryFold(body, scope, op => definitions.has(op) ||
    !!adapters && Object.hasOwn(adapters, op), validate);
  const normalized = fold === body ? validate(body, scope) : fold;
  if (fold !== body && fold._tag === "List") {
    const index = params.indexOf(name(fold.items[1]!));
    if (index >= 0) foldInputs.set(helper.name, index);
  }
  // Constrain form parameters before checking calls, keeping the original body spans.
  // The generated ascriptions are erased by the emitter after inference.
  const typedBody = inputs ? list(body, [
    sym(body, "let"),
    vector(body, fixedParams.flatMap(p => [p, list(p, [sym(p, ":"), p, inputs.get(name(p)!)!])])),
    normalized,
  ]) : normalized;
  const fn = list(body, [sym(body, "fn"), vector(body, fixedParams), typedBody]);
  return list(body, [sym(body, "define"), sym(body, helper.name), fn]);
}

export function emitCheckedHelpers(
  root: HelperFunctionDef,
  adapters: Readonly<Record<string, FormBuilderLoweringAdapter>> | undefined,
  definitions: ReadonlyMap<string, HelperFunctionDef>,
  state: RecursiveHelperEmissionState,
  used?: Set<string>,
  inputs?: ReadonlyMap<string, SExpr>,
) {
  const existing = state.emittedNames;
  const names = new Map<string, string>();
  const foldInputs = new Map<string, number>();
  const group: { helper: HelperFunctionDef; path: string[]; syntax: SExpr; expressions: SExpr[] }[] = [];
  let next = existing.size;
  function collect(helper: HelperFunctionDef, parents: string[]) {
    const isForm = inputs && helper === root;
    const path = isForm ? [] : [...parents, helper.name];
    if (parents.includes(helper.name)) throw new CheckedHelperError("recursive call", helper.body, parents);
    if (names.has(helper.name)) return;
    if (!isForm) used?.add(helper.name);
    const expressions: SExpr[] = [];
    try {
      const syntax = prepare(helper, adapters, definitions, dep => collect(dep, path), expressions, foldInputs, isForm ? inputs : undefined);
      names.set(helper.name, existing.get(helper.name) ?? "__formaCore" + next++);
      group.push({helper, path, syntax, expressions});
    } catch (error) {
      if (error instanceof CheckedHelperError) throw error;
      throw new CheckedHelperError(String(error), expressions.at(-1) ?? helper.body, path);
    }
  }
  collect(root, []);
  const syntax = group.map(item => item.syntax);
  const result = Effect.runSync(Effect.result(checkLoweredProgram(syntax.map(lower), syntax, undefined,
    {builtinScheme: projectionScheme})));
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
  const functions = group.flatMap(({helper, path}, i) => {
    if (existing.has(helper.name)) return [];
    const def = checked.core[i]!;
    if (def._tag !== "Def" || def.expr._tag !== "Lam") throw Error("expected a function definition");
    const identifier = names.get(helper.name)!;
    try {
      return [{name: helper.name, identifier, ...emitFunction(def.expr, identifier, names, checked, i, state.observeKeys)}];
    } catch (error) {
      throw new CheckedHelperError(String(error), helper.body, path);
    }
  });
  for (const fn of functions) {
    if (fn.usesStr) state.runtime.add("str");
    if (fn.usesRecord) state.runtime.add("remember");
    if (fn.usesFold) state.runtime.add("fold");
    state.emittedNames.set(fn.name, fn.identifier);
    state.emittedCode.set(fn.name, fn.code);
  }
  return names.get(root.name)!;
}

function emitFunction(
  lambda: Extract<CoreExpr, {_tag: "Lam"}>,
  identifier: string,
  names: ReadonlyMap<string, string>,
  checked: Effect.Success<ReturnType<typeof checkLoweredProgram>>,
  index: number,
  observeKeys = false,
) {
  const types: string[] = [];
  let type = applyType(checked.subst, checked.types[index]!);
  for (const _ of lambda.params) {
    if (type._tag !== "TFun" || type.rest || (type.effect && type.effect._tag !== "EEmpty")) throw Error("expected a pure function");
    const arg = type.arg;
    if (arg._tag === "TCon" && arg.name === "Bool") types.push("boolean");
    else if (arg._tag === "TCon" && arg.name === "String") types.push("string");
    // An unchecked caller may supply a Syntax hole. __formaFold validates
    // its representation before exposing a single entry to the callback.
    else if (arg._tag === "TApp" && arg.con._tag === "TCon" && arg.con.name === "Map") types.push("");
    else if (arg._tag === "TVar" || (arg._tag === "TCon" && arg.name === "Unknown")) types.push("");
    else throw Error("unsupported inferred parameter type");
    type = type.res;
  }

  let usesStr = false;
  let usesFold = false;
  let usesRecord = false;
  const entryKeys = new Set<string>();
  let next = 0;
  function emit(expr: CoreExpr, scope: ReadonlyMap<string, string>): string {
    switch (expr._tag) {
      case "Ascribe": return emit(expr.expr, scope);
      case "Var": {
        if (expr.name === "@skip") return "undefined";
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
      case "Record": {
        const literal = `({${expr.fields.map(f => `[${JSON.stringify(f.label.slice(1))}]: ${emit(f.value, scope)}`).join(", ")}} as const)`;
        if (!observeKeys) return literal;
        usesRecord = true;
        const keys = JSON.stringify(expr.fields.map(f => f.label.slice(1)));
        return `__formaRemember(${literal}, ${keys}, ${keys})`;
      }
      case "If": {
        const condition = checked.nodeTypes.get(expr.cond.id);
        const resolved = condition && applyType(checked.subst, condition);
        if (resolved?._tag !== "TCon" || resolved.name !== "Bool") throw Error("expected Bool condition");
        return `(${emit(expr.cond, scope)} ? ${emit(expr.then, scope)} : ${emit(expr.else_, scope)})`;
      }
      case "App": {
        if (expr.fn._tag !== "Var" || scope.has(expr.fn.name)) break;
        if (expr.fn.name === "@recordEntries") {
          if (expr.args[0]?._tag !== "Record") throw Error("expected a record literal");
          return emit(expr.args[0], scope);
        }
        if (expr.fn.name === "@fold") {
          const [record, fn] = expr.args;
          if (!record || fn?._tag !== "Lam") throw Error("invalid record fold");
          usesFold = true;
          const inner = new Map(scope);
          const args = fn.params.map(p => {
            const local = "v" + next++;
            inner.set(p.name, local);
            return local;
          });
          entryKeys.add(args[0]!);
          return `__formaFold(${emit(record, scope)}, (${args.join(", ")}) => ${emit(fn.body, inner)})`;
        }
        if (expr.fn.name === "@write") {
          const [key, value] = expr.args.map(a => emit(a, scope));
          return `([${key}, ${value}, ${entryKeys.has(key!)}] as const)`;
        }
        if (expr.fn.name === "nil?") return `(${emit(expr.args[0]!, scope)} == null)`;
        if (expr.fn.name === "keyword/name") return `(${emit(expr.args[0]!, scope)}).replace(/^:/, "")`;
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
  return { code, usesStr, usesFold, usesRecord };
}
