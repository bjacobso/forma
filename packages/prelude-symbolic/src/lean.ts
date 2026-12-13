import type { SymbolicObligation, SymbolicTerm } from "./symbolic-types.js";

const comparisons = { Lt: "<", Lte: "≤", Gt: ">", Gte: "≥" } as const;

/** No source names, comments or user tactics enter the Lean module. */
export function emitLean(obligation: SymbolicObligation): string | undefined {
  if (obligation.kind !== "prove" || !obligation.holds) return undefined;
  const names = new Map<string, string>();
  const binders: string[] = [];
  let next = 0;
  for (const { smtName, sort } of obligation.flattenedVars) {
    if (sort.kind !== "Int" && sort.kind !== "Bool") return undefined;
    const id = "v" + next++;
    names.set(smtName, id);
    binders.push("(" + id + " : " + sort.kind + ")");
  }

  function emit(t: SymbolicTerm, env: ReadonlyMap<string, string>): string {
    const sub = (term: SymbolicTerm) => emit(term, env);
    switch (t.kind) {
      case "BoolLit": return t.value ? "true" : "false";
      case "IntLit":
        if (!Number.isSafeInteger(t.value)) throw new RangeError("Unsafe integer literal.");
        return "(" + t.value + " : Int)";
      case "Var": {
        const id = env.get(t.name);
        if (!id) throw new Error("Unbound symbolic variable.");
        return id;
      }
      case "Let": {
        const local = new Map(env);
        const lets = t.bindings.map(b => {
          const value = emit(b.value, local);
          const id = "v" + next++;
          local.set(b.name, id);
          return "let " + id + " := " + value + "; ";
        });
        return "(" + lets.join("") + emit(t.body, local) + ")";
      }
      case "If": return "(if " + sub(t.cond) + " then " + sub(t.thenBranch) + " else " + sub(t.elseBranch) + ")";
      case "Not": return "(!" + sub(t.arg) + ")";
      case "Implies": return "((!" + sub(t.premise) + ") || " + sub(t.conclusion) + ")";
      case "And": return t.args.length ? "(" + t.args.map(sub).join(" && ") + ")" : "true";
      case "Or": return t.args.length ? "(" + t.args.map(sub).join(" || ") + ")" : "false";
      case "Eq": return "(" + sub(t.left) + " == " + sub(t.right) + ")";
      case "Neq": return "(" + sub(t.left) + " != " + sub(t.right) + ")";
      case "Add": return "(" + t.args.map(sub).join(" + ") + ")";
      case "Neg": return "(-" + sub(t.arg) + ")";
      case "Sub": return "(" + sub(t.left) + " - " + sub(t.right) + ")";
      case "Lt": case "Lte": case "Gt": case "Gte":
        return "(decide (" + sub(t.left) + " " + comparisons[t.kind] + " " + sub(t.right) + "))";
      default: throw new TypeError("Unsupported Lean term.");
    }
  }

  try {
    const premise = obligation.when ? emit(obligation.when, names) + " = true → " : "";
    const goal = emit(obligation.holds, names) + " = true";
    return [
      "theorem formaLaw " + binders.join(" ") + " :",
      "    " + premise + goal + " := by",
      "  try simp_all",
      "  all_goals omega",
      "#print axioms formaLaw",
      "",
    ].join("\n");
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return undefined;
    throw error;
  }
}
