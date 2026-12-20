import { spanLocator, type LocatedSpan } from "../diagnostic/locations.js";
import { authorNames } from "../diagnostic/diagnostic.js";
import { sourceTraceOf } from "../evaluator/source-trace.js";
import { children, type Loc, type SExpr } from "../reader/types.js";
import type { ModuleGraph } from "./graph.js";
import { generatedBindingName } from "./link.js";

export interface ModuleDefinitionLocation {
  readonly name: string;
  readonly generatedName: string;
  readonly definition: LocatedSpan;
  readonly expansions: readonly { readonly name: string; readonly call: LocatedSpan }[];
}

/** @experimental Definition-level sidecar for named value bindings in linked
 * Effect modules. No source text or compiler code is needed in the runtime.
 * Expansion sites identify authored macro calls, not individual JS instructions.
 */
export function moduleDefinitionLocations(graph: ModuleGraph): readonly ModuleDefinitionLocation[] {
  const result: ModuleDefinitionLocation[] = [];
  for (const module of graph.modules) {
    const locate = spanLocator(module.source);
    const span = (loc: Loc) => locate({ sourceId: module.id, startOffset: loc.start, endOffset: loc.end });
    const bindings = new Map([...module.bindings.values()].map(b => [b.symbol, b]));
    for (const expression of module.expressions) {
      if (expression._tag !== "List" || expression.items[0]?._tag !== "Sym" ||
          expression.items[0].name !== "define" || expression.items[1]?._tag !== "Sym") continue;
      const binding = bindings.get(expression.items[1].name);
      if (!binding || binding.kind !== "value") continue;
      const expansions = new Map<string, {name: string; call: LocatedSpan}>();
      const visit = (node: SExpr): void => {
        for (const { macroName, loc } of sourceTraceOf(node).macroOrigins ?? []) {
          if (loc.sourceId && loc.sourceId !== module.id) continue;
          const key = JSON.stringify([macroName, loc.start, loc.end]);
          if (!expansions.has(key)) expansions.set(key, { name: authorNames(macroName), call: span(loc) });
        }
        for (const child of children(node)) visit(child);
      };
      visit(expression);
      result.push({
        name: binding.name, generatedName: generatedBindingName(binding),
        definition: span(sourceTraceOf(expression).loc),
        expansions: [...expansions.values()].sort((a,b) => a.call.startOffset - b.call.startOffset),
      });
    }
  }
  return result;
}
