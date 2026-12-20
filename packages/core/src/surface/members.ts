import { copySourceTrace } from "../evaluator/source-trace.js";
import type { SExpr } from "../reader/types.js";
import { head, name, list, sym, vector } from "./effect.js";
import { surfaceError } from "./errors.js";

// Share the single-key checker, interpreter and emitter. Each operand occurs
// once, with its own source location. Later writes replace earlier ones.
function lowerAssocPairs(e: SExpr, items: readonly SExpr[]): SExpr {
  if (items.length % 2 !== 0) {
    throw surfaceError("assoc needs a value after every key", items.at(-1)!, "surface/assoc-pairs");
  }
  let updated = items[1]!;
  for (let i = 2; i < items.length; i += 2) {
    updated = list(e, [items[0]!, updated, items[i]!, items[i + 1]!]);
  }
  return updated;
}

// Lower before both HM checking and Effect projection. Intermediate keys are
// required record fields. A map lookup or optional parent produces an Option,
// so the ordinary checker requires the author to handle its absence explicitly.
export function lowerUpdate(e: SExpr, items: readonly SExpr[], bound: ReadonlySet<string>): SExpr | undefined {
  const op = head(e);
  if (op === "assoc" && !bound.has(op) && items.length > 4) return lowerAssocPairs(e, items);
  if (op !== "assoc-in" || bound.has(op)) return;
  if (items.length < 4 || items.length % 2 !== 0) {
    throw surfaceError("assoc-in needs a base and complete path/value pairs", items.at(-1) ?? e, "surface/assoc-path");
  }
  if (bound.has("get") || bound.has("assoc")) {
    throw surfaceError("assoc-in requires the built-in get and assoc", e, "surface/assoc-path");
  }
  const bindings: SExpr[] = [];
  let serial = 0;
  const once = (value: SExpr): SExpr => {
    if (value._tag === "Sym") return value;
    let id: string;
    do { id = `assocBase${e.loc.start}_${serial++}`; } while (bound.has(id));
    const local = sym(value, id);
    bindings.push(local, value);
    return local;
  };
  let updated = items[1]!;
  for (let i = 2; i < items.length; i += 2) {
    const path = items[i]!;
    if (path._tag !== "Vector" || !path.items.length) {
      throw surfaceError("assoc-in expects a nonempty path vector", path, "surface/assoc-path");
    }
    const parents: SExpr[] = [];
    let target = updated;
    for (const field of path.items.slice(0, -1)) {
      if (!name(field)?.startsWith(":")) {
        throw surfaceError("Intermediate assoc-in keys must be record field keywords", field, "surface/assoc-path");
      }
      target = once(target);
      parents.push(target);
      target = list(field, [sym(field, "get"), target, field]);
    }
    updated = list(path, [sym(path, "assoc"), target, path.items.at(-1)!, items[i + 1]!]);
    for (let j = parents.length - 1; j >= 0; j--) {
      updated = list(path, [sym(path, "assoc"), parents[j]!, path.items[j]!, updated]);
    }
  }
  return bindings.length ? list(e, [sym(e, "let"), vector(e, bindings), updated]) : updated;
}

export function patternBindings(e: SExpr | undefined): readonly string[] {
  if (!e) return [];
  if (e._tag === "Sym") return /^[a-z_$]/.test(e.name) && e.name !== "_" ? [e.name] : [];
  if (e._tag === "Vector" || e._tag === "List") return e.items.flatMap(patternBindings);
  if (e._tag === "Map") return e.pairs.flatMap(([,v]) => patternBindings(v));
  return [];
}
/** A resolved module value binding (`name__forma_<module>_d<n>`). Module
 * resolution only renames declarations, and a lowercase declaration is a value,
 * so its members are record fields even when its definition is checked or
 * evaluated in another batch. */
const moduleValue = (root: string): boolean => /^[a-z_$]/.test(root) && root.includes("__forma_");
/** Only lexical values use record access. Nominal members stay qualified symbols. */
export function lowerMembers(e: SExpr, bound: ReadonlySet<string>): SExpr {
  // At program level (: name Type) declares a binding. Nested (: value Type)
  // ascribes a value and may contain lexical field access.
  if (head(e) === ":") return e;
  return lowerValue(e, bound);
}

function lowerValue(e: SExpr, bound: ReadonlySet<string>): SExpr {
  return copySourceTrace(e, lowerMembersInner(e, bound));
}

function lowerMembersInner(e: SExpr, bound: ReadonlySet<string>): SExpr {
  if (e._tag === "Sym") {
    const [root,...fields] = e.name.split(".");
    return fields.length && (bound.has(root!) || moduleValue(root!)) ? fields.reduce((r,f)=>list(e,[sym(e,"get"),r,sym(e,`:${f}`)]),sym(e,root!)) : e;
  }
  if (e._tag === "Map") {
    const pairs = e.pairs.map(([k,v])=>[k,lowerValue(v,bound)] as const);
    return pairs.every(([,v],i)=>v === e.pairs[i]![1]) ? e : {...e,pairs};
  }
  if (e._tag === "Vector") {
    const items = e.items.map(v=>lowerValue(v,bound));
    return items.every((v,i)=>v===e.items[i]) ? e : {...e,items};
  }
  if (e._tag !== "List" || ["quote","quasiquote","type","__sum-type","__schema"].includes(head(e) ?? "")) return e;
  let items: readonly SExpr[];
  if (head(e) === ":") {
    items = e.items.map((value, i) => i === 1 ? lowerValue(value, bound) : value);
  } else if ((head(e)==="fn" || head(e)==="lambda") && e.items[1]?._tag==="Vector") {
    const scope = new Set([...bound,...patternBindings(e.items[1])]);
    items = [...e.items.slice(0,2),...e.items.slice(2).map(v=>lowerValue(v,scope))];
  } else if (["let","do!"].includes(head(e) ?? "") && e.items[1]?._tag==="Vector") {
    const scope = new Set(bound), bindings: SExpr[] = [];
    for (let i=0;i<e.items[1].items.length;i+=2) {
      const p=e.items[1].items[i]!,value=e.items[1].items[i+1];
      if (!value) {bindings.push(p);break;}
      if (name(p)===":let" && value._tag === "Vector") {
        const pure: SExpr[]=[];
        for (let j=0;j<value.items.length;j+=2) {const binder=value.items[j]!,rhs=value.items[j+1]; if (!rhs) {pure.push(binder);break;} pure.push(binder,lowerValue(rhs,scope)); patternBindings(binder).forEach(n=>scope.add(n));}
        bindings.push(p,copySourceTrace(value,{...value,items:pure}));
      } else {bindings.push(p,lowerValue(value,scope)); patternBindings(p).forEach(n=>scope.add(n));}
    }
    items = [e.items[0]!,copySourceTrace(e.items[1],{...e.items[1],items:bindings}),...e.items.slice(2).map(v=>lowerValue(v,scope))];
  } else if (/^->>?(?:__forma_|$)/.test(head(e) ?? "") && !bound.has(head(e)!)) {
    // The thread macro supplies one argument. Resolve lexical fields now,
    // but lower each partial update only after the macro fills that slot.
    items = e.items.map((step, i) =>
      i >= 2 && step._tag === "List" && ["assoc", "assoc-in"].includes(head(step) ?? "")
        ? copySourceTrace(step, { ...step, items: step.items.map(v => lowerValue(v, bound)) })
        : lowerValue(step, bound));
  } else if (head(e)==="match" || head(e)==="catch") {
    items=e.items.map((v,i)=>i<2 ? lowerValue(v,bound) : i%2===0 ? v : lowerValue(v,new Set([...bound,...patternBindings(e.items[i-1])])));
  } else if (head(e)==="define" && e.items[2]?._tag==="Vector" && e.items.length>3) {
    const scope=new Set([...bound,...patternBindings(e.items[2])]);
    items=[...e.items.slice(0,3),...e.items.slice(3).map(v=>lowerValue(v,scope))];
  } else items=e.items.map(v=>lowerValue(v,bound));
  return lowerUpdate(e, items, bound) ?? (items.every((v,i)=>v===e.items[i]) ? e : {...e,items});
}
export function moduleBindings(exprs: readonly SExpr[]): ReadonlySet<string> {
  return new Set(exprs.flatMap(e=>head(e)==="define" && e._tag==="List" && name(e.items[1]) ? [name(e.items[1])!] : []));
}
