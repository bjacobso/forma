import { parse, toSExprMany } from "../reader/parser.js";
import type { SExpr } from "../reader/types.js";
import { head, name } from "../surface/effect.js";

/** Migrate 0.18 field syntax in a single Forma source. Offsets are UTF-16. */
export function migrateOptionalFields(source: string) {
  const parsed = parse(source);
  if (parsed.errors.length) throw new SyntaxError("Cannot migrate malformed Forma source");
  const edits: { start: number; end: number; text: string }[] = [];
  function visit(type: SExpr): void {
    if (type._tag === "Map") {
      for (const [, value] of type.pairs) {
        if (value._tag === "List" && head(value) === "Option") {
          const {start, end} = value.items[0]!.loc;
          edits.push({start, end, text: "Optional"});
        }
        visit(value);
      }
    } else if (type._tag === "List" && !["quote", "Literal", "Enum"].includes(head(type) ?? "")) {
      type.items.slice(1).forEach(visit);
    }
  }
  for (const expr of toSExprMany(parsed.redTree)) {
    if (expr._tag !== "List") continue;
    const op = head(expr);
    if (["type", "class", "error", ":"].includes(op ?? "") && expr.items[2]) visit(expr.items[2]);
    if (op === "form") {
      for (let i = expr.items[2]?._tag === "Str" ? 3 : 2; i + 1 < expr.items.length; i += 2) {
        if (!name(expr.items[i])?.startsWith(":")) break;
        if ([":types", ":ir"].includes(name(expr.items[i]) ?? "")) visit(expr.items[i + 1]!);
      }
    }
  }
  for (const {start,end,text} of edits.slice().reverse()) {
    source = source.slice(0,start) + text + source.slice(end);
  }
  return {source, edits};
}
