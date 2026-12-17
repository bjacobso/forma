import type { SExpr } from "../reader/types.js";
import { splitTypeMetadata } from "../surface/domain.js";
import { head } from "../surface/effect.js";
import { resolveTypeAlias } from "../surface/type-alias.js";
import { mapKey } from "./ir-lowering.js";

interface Node {
  optional?: string[];
  optionalJson?: string[];
  optionalOption?: string[];
  fields?: [string, number][];
  item?: number;
  dictionary?: number;
  variants?: number[];
  required?: string[];
  tags?: [string, string][];
}

// Keep just the shape needed to distinguish omitted Optional fields from
// literal JSON nulls. Numeric references let recursive records share a plan.
export function wirePlan(root: SExpr, types: ReadonlyMap<string, SExpr>): Node[] {
  const nodes: Node[] = [];
  const seen = new Map<string, number>();
  const bare = (t: SExpr) => splitTypeMetadata(resolveTypeAlias(splitTypeMetadata(t).type, types)).type;
  function visit(type: SExpr): number {
    let t = bare(type);
    const wrappers = new Set<SExpr>();
    while (t._tag === "List" && ["Optional", "Nullable"].includes(head(t) ?? "")) {
      if (wrappers.has(t)) throw new Error("Cyclic Option type in builder IR");
      wrappers.add(t);
      t = bare(t.items[1]!);
    }
    if (t._tag !== "Map" && !["List","Union","Option","Map","Record"].includes(head(t) ?? "")) return -1;
    // Generic aliases allocate fresh syntax on every substitution.
    const key = JSON.stringify(t, (k, value) => k === "loc" ? undefined : value);
    const prior = seen.get(key);
    if (prior !== undefined) return prior;
    const node: Node = {};
    const index = nodes.push(node) - 1;
    seen.set(key, index);
    if (t._tag === "Map") {
      node.required = [];
      for (const [key, field] of t.pairs) {
        const k = mapKey(key);
        const fieldType = bare(field);
        if (fieldType._tag === "List" && head(fieldType) === "Optional") {
          (node.optional ??= []).push(k);
          const inner = bare(fieldType.items[1]!);
          if (head(inner) === "Option") (node.optionalOption ??= []).push(k);
          if (head(inner) === "Nullable" || inner._tag === "Sym" && inner.name === "Json") (node.optionalJson ??= []).push(k);
        } else node.required.push(k);
        if (field._tag === "Str") (node.tags ??= []).push([k, field.value]);
        const child = visit(field);
        if (child >= 0) (node.fields ??= []).push([k, child]);
      }
    } else if (t._tag === "List") {
      if (head(t) === "List") node.item = visit(t.items[1]!);
      else if (head(t) === "Map" || head(t) === "Record") node.dictionary = visit(t.items.at(-1)!);
      else if (head(t) === "Option") node.fields = [["value", visit(t.items[1]!)]];
      else node.variants = [...new Set(t.items.slice(1).map(visit).filter(i => i >= 0))];
    }
    return index;
  }
  visit(root);
  // Without any optional fields, all shapes share the plain JSON projection.
  return nodes.some(n => n.optional) ? nodes : [];
}
