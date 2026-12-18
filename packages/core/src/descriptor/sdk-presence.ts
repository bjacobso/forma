import { camelIdentifier } from "../mechanics/naming.js";
import type { SExpr } from "../reader/types.js";
import { head, name } from "../surface/effect.js";
import type { FormDescriptor } from "./FormDescriptor.js";

type Guard = { condition: string; code: string; message: string };

function field(record: SExpr | undefined, key: string) {
  return record?._tag === "Map" ? record.pairs.find(([k]) => name(k) === ":" + key)?.[1] : undefined;
}

function problem(expr: SExpr | undefined) {
  if (expr?._tag !== "Vector" || expr.items.length !== 1) return;
  const item = expr.items[0];
  const code = field(item, "code"), message = field(item, "message");
  if (name(field(item, "severity")) === ":error" && code?._tag === "Str" && message?._tag === "Str") {
    return { code:code.value, message:message.value };
  }
}

const empty = (e: SExpr | undefined) => e?._tag === "Vector" && !e.items.length;

/** Recognize input-only guards. Never lower a branch past an unknown cond arm. */
export function presenceChecks(form: FormDescriptor) {
  const spec = form.surface!;
  const check = spec.options.get(":check");
  const guards: Guard[] = [];
  const bound = new Set<string>();
  const access = (hole: string) => 'input[' + JSON.stringify(camelIdentifier(hole)) + ']';
  function absent(expr: SExpr | undefined) {
    const hole = name(expr);
    if (!hole || !bound.has(hole) || head(spec.holes.get(hole)) !== "Optional") return;
    return '(' + access(hole) + ' === undefined)';
  }

  function predicate(expr: SExpr | undefined): string | undefined {
    if (expr?._tag !== "List") return;
    const op = head(expr), [,a,b] = expr.items;
    if (op === "nil?" && expr.items.length === 2) return absent(a);
    if (op === "not" && expr.items.length === 2) {
      const term = predicate(a);
      return term && '!' + term;
    }
    if (expr.items.length !== 3) return;
    if (op === "=" && b?._tag === "Str" && name(a) && bound.has(name(a)!)) {
      const type = spec.holes.get(name(a)!);
      if (name(type) === "String" || (type?._tag === "List" && head(type) === "Union" &&
          type.items.slice(1).every(t => t._tag === "Str"))) {
        return '(' + access(name(a)!) + ' === ' + JSON.stringify(b.value) + ')';
      }
    }
    // (= (count (filter (fn [x] (not (nil? x))) [a b ...])) n)
    if (op === "=" && b?._tag === "Num" && a?._tag === "List" && head(a) === "count" && a.items.length === 2) {
      const filter = a.items[1];
      if (filter?._tag !== "List" || head(filter) !== "filter" || filter.items.length !== 3) return;
      const [,fn,items] = filter.items;
      if (fn?._tag !== "List" || head(fn) !== "fn" || fn.items.length !== 3 || items?._tag !== "Vector") return;
      const [,params,body] = fn.items;
      if (params?._tag !== "Vector" || params.items.length !== 1 || !name(params.items[0]) ||
          body?._tag !== "List" || head(body) !== "not" || body.items.length !== 2) return;
      const nil = body.items[1];
      if (nil?._tag !== "List" || head(nil) !== "nil?" || nil.items.length !== 2 ||
          name(nil.items[1]) !== name(params.items[0])) return;
      const terms = items.items.map(absent);
      if (terms.length && terms.every(Boolean)) return '(' + terms.map(t => 'Number(!' + t + ')').join(' + ') + ' === ' + b.value + ')';
      return;
    }
    const left = predicate(a), right = predicate(b);
    const operator = op === "=" ? "===" : op === "and" ? "&&" : op === "or" ? "||" : undefined;
    if (left && right && operator) return '(' + left + ' ' + operator + ' ' + right + ')';
    return;
  }

  function collect(body: SExpr): boolean {
    if (body._tag !== "List") return empty(body);
    const [,test,yes,no] = body.items;
    if (head(body) === "concat") return body.items.slice(1).map(collect).every(Boolean);
    if (head(body) === "if" && body.items.length === 4) {
      const condition = predicate(test);
      const error = empty(no) ? problem(yes) : empty(yes) ? problem(no) : undefined;
      if (!condition || !error) return false;
      guards.push({ condition:empty(no) ? condition : '!' + condition, ...error });
      return true;
    }
    if (head(body) === "cond" && body.items.length % 2 === 1) {
      for (let i = 1; i < body.items.length; i += 2) {
        const arm = body.items[i], result = body.items[i+1];
        if (name(arm) === ":else") return empty(result);
        const condition = predicate(arm), error = problem(result);
        if (!condition || !error) return false;
        guards.push({condition,...error});
      }
      return true;
    }
    return false;
  }

  let residual = !!check;
  if (check?._tag === "List" && head(check) === "fn" && check.items.length === 3) {
    const params = check.items[1];
    const param = params?._tag === "Vector" && params.items.length === 1 ? params.items[0] : undefined;
    const keys = field(param, "keys");
    if (param?._tag === "Map" && param.pairs.length === 1 && keys?._tag === "Vector") {
      for (const key of keys.items) if (name(key)) bound.add(name(key)!);
      residual = !collect(check.items[2]!);
    }
  }
  const coverage = { codes: guards.map(g => g.code), residual, scope:spec.options.has(":scope") };
  const code = guards.map(({condition, code, message}) =>
    '  if (' + condition + ') throw Object.assign(new Error(' + JSON.stringify(message) + '), ' +
    JSON.stringify({code, form:form.name}) + ');').join("\n");
  return { coverage, code };
}
