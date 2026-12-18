import { headSym, type SExpr } from "../reader/types.js";
import { list, name, sym } from "../surface/effect.js";
import type { PreludeUnit } from "./bootstrap.js";
import { collectPreludeDefinitions, mapKey } from "./ir-lowering.js";
import { typeName } from "../mechanics/naming.js";
import { wirePlan } from "./builder-wire.js";

/** Only specialize JSON leaves. Preserve list, presence and dictionary semantics. */
function bindJson(t: SExpr, target: string, path: string): SExpr {
  if (name(t) === "Json") return sym(t,target);
  if (t._tag === "List" && ["List","Map","Optional","Option","Nullable"].includes(headSym(t) ?? "")) {
    const index = headSym(t) === "Map" ? 2 : 1;
    if (!t.items[index]) throw new Error("Missing JSON element at " + path);
    return list(t,t.items.map((item,i) => i === index ? bindJson(item,target,path) : item));
  }
  throw new Error("Expected a Json leaf at " + path);
}

export function sdkContracts(sources: readonly PreludeUnit[], types: Map<string,SExpr>,
  bindings: Readonly<Record<string,string>>, results: Readonly<Record<string,string>>) {
  const replacements = new Map<string,SExpr>();
  for (const [path,target] of Object.entries(bindings)) {
    const index = path.lastIndexOf(".");
    const owner = path.slice(0,index), key = path.slice(index+1);
    const row = types.get(owner);
    if (index < 1 || row?._tag !== "Map" || !row.pairs.some(([k]) => mapKey(k) === key))
      throw new Error("Unknown JSON field " + path);
    if (!types.has(target)) throw new Error("Missing schema " + target + " for " + path);
    const next: SExpr = {...row,pairs:row.pairs.map(([k,v]) => [k,mapKey(k) === key ? bindJson(v,target,path) : v])};
    types.set(owner,next);
    replacements.set(owner,next);
  }
  const units = replacements.size ? sources.map(unit => ({...unit,expressions:unit.expressions.map(e => {
    if (e._tag !== "List" || headSym(e) !== "type") return e;
    const replacement = replacements.get(name(e.items[1]) ?? "");
    return replacement ? list(e,[...e.items.slice(0,2),replacement,...e.items.slice(3)]) : e;
  })})) : sources;

  const decoders: Record<string,string> = Object.create(null);
  const imports: string[] = [];
  const fieldSelections = new Map<string, string>();
  if (Object.keys(results).length) {
    const defs = collectPreludeDefinitions(units);
    imports.push('import { Schema as __S } from "effect";','import * as __contracts from "./_schemas.js";');
    for (const [helper,contract] of Object.entries(results)) {
      const body = defs.helperDefs.get(helper)?.body;
      if (!body || !defs.recursiveHelpers.has(helper)) throw new Error("Expected a recursive helper for " + helper);
      let row = types.get(contract);
      if (!row) throw new Error("Missing result contract " + contract + " for " + helper);
      let schema = "__contracts." + typeName(contract) + "Schema";
      // A fold returning a subrecord declares its keys in the empty-input result.
      // Check every computed value against the selected fields, including extra keys.
      const fold = body._tag === "List" && headSym(body) === "get" ? body.items[1] : undefined;
      const seed = fold?._tag === "List" && headSym(fold) === "reduce" ? fold.items[2] : undefined;
      const key = body._tag === "List" ? body.items[2] : undefined;
      const result = seed?._tag === "Map" && key?._tag === "Sym" && key.name.startsWith(":")
        ? seed.pairs.find(([k]) => mapKey(k) === mapKey(key))?.[1] : undefined;
      if (result?._tag === "Map" && result.pairs.length && row._tag === "Map") {
        const keys = result.pairs.map(([k]) => mapKey(k));
        const pairs = row.pairs.filter(([k]) => keys.includes(mapKey(k)));
        if (pairs.length !== keys.length) throw new Error(helper + " needs fields " + keys.join(", ") + " on " + contract);
        if (pairs.length !== row.pairs.length) {
          fieldSelections.set(contract, helper);
          row = {...row, pairs};
          const fields = keys.map(k => {
            const key = JSON.stringify(k);
            return `[${key}]: ${schema}.fields[${key}]`;
          });
          schema = "__S.Struct({" + fields.join(", ") + "})";
        }
      }
      const id = "__decodeResult" + Object.keys(decoders).length;
      decoders[helper] = id;
      const plan = JSON.stringify(wirePlan(row,types));
      imports.push(`const ${id}Schema = __S.decodeUnknownSync(${schema}, {onExcessProperty:"error"});`,
        `function ${id}(raw: unknown) { return ${id}Schema(__formaProject(raw, ${plan})); }`);
    }
  }
  return {units, decoders, imports, fieldSelections};
}
