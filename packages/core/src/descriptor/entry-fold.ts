import type { SExpr } from "../reader/types.js";
import { head, list, name, sym, vector } from "../surface/effect.js";
import { visitFreeSymbols } from "../surface/helpers.js";
import { builtinScheme } from "../type/builtin-schemes.js";
import { type Type, fnType, mono, Scheme, TApp, TCon, tBool, tStr, TVar } from "../type/types.js";

// These operations exist only in descriptor projections. A step either writes
// one entry or leaves the accumulator alone. The checker unifies all writes.
export function projectionScheme(op: string) {
  const input = TVar("input"), output = TVar("output");
  const record = (v: Type) => TApp(TCon("Map"), [tStr, v]);
  const entry = TApp(TCon("@Entry"), [output]);
  switch (op) {
    // A heterogeneous field can be copied or tested for nil, but cannot
    // satisfy a concrete constraint (e.g. using every value as a Bool).
    case "@recordEntries": return Scheme(["input"], [], fnType([input], record(TCon("@Field"))));
    case "@fold": return Scheme(["input", "output"], [],
      fnType([record(input), fnType([tStr, input], entry)], record(output)));
    case "@write": return Scheme(["output"], [], fnType([tStr, output], entry));
    case "@skip": return Scheme(["output"], [], entry);
    case "nil?": return Scheme(["input"], [], fnType([input], tBool));
    case "keyword/name": return mono(fnType([tStr], tStr));
    default: return builtinScheme(op);
  }
}

/** Eliminate a write-only accumulator. Reject reads, shadowed operations and
 * other folds rather than changing the order or multiplicity of their writes. */
export function lowerEntryFold(
  body: SExpr,
  scope: ReadonlySet<string>,
  overridden: (op: string) => boolean,
  validate: (expr: SExpr, scope: ReadonlySet<string>) => SExpr,
): SExpr {
  if (body._tag !== "List" || head(body) !== "reduce") return body;
  const [, fn, init, entries] = body.items;
  if (body.items.length !== 4 || init?._tag !== "Map" || init.pairs.length ||
      entries?._tag !== "List" || head(entries) !== "meta/entries" || entries.items.length !== 2 ||
      fn?._tag !== "List" || head(fn) !== "fn" || fn.items.length !== 3 ||
      fn.items[1]?._tag !== "Vector" || fn.items[1].items.length !== 2) {
    throw Error("reduce requires an empty record and an inline meta/entries callback");
  }
  const [acc, pair] = fn.items[1].items;
  if (acc?._tag !== "Sym" || pair?._tag !== "Vector" || pair.items.length !== 2 ||
      !pair.items.every(p => p._tag === "Sym")) throw Error("reduce expects [acc [key value]]");
  const locals = [acc, ...pair.items].map(p => name(p)!);
  if (new Set(locals).size !== 3 || locals.some(p => p === "_" || p.startsWith(":"))) {
    throw Error("reduce requires distinct bindings");
  }
  const inner = new Set([...scope, ...locals]);
  for (const op of ["reduce", "fn", "meta/entries", "assoc", "if"]) {
    if (overridden(op) || inner.has(op)) throw Error("overridden fold operation " + op);
  }
  const source = validate(entries.items[1]!, scope);
  function operand(expr: SExpr) {
    visitFreeSymbols([expr], id => {
      if (id === locals[0]) throw Error("reduce cannot read the accumulator");
    });
    return validate(expr, inner);
  }
  function step(e: SExpr): SExpr {
    if (e._tag === "Sym" && e.name === locals[0]) return sym(e, "@skip");
    if (e._tag === "List" && e.items.length === 4) {
      const [, first, left, right] = e.items;
      if (head(e) === "if") {
        return list(e, [e.items[0]!, operand(first!), step(left!), step(right!)]);
      }
      if (head(e) === "assoc" && first?._tag === "Sym" && first.name === locals[0]) {
        return list(e, [sym(e, "@write"), operand(left!), operand(right!)]);
      }
    }
    throw Error("reduce branches must return the accumulator or assoc one entry");
  }
  const callback = list(fn, [fn.items[0]!, vector(pair, pair.items), step(fn.items[2]!)]);
  return list(body, [sym(body, "@fold"), source, callback]);
}
