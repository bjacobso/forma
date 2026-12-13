import { parse, toSExprMany, type SExpr } from "@forma-language/core/reader";
import { prepareSamples, type LawSample } from "./coverage.js";

export interface DecisionCandidate {
  readonly expression: string;
  readonly source: string;
  readonly laws: readonly LawSample[];
  readonly status: "rejected" | "survived";
}

export interface DecisionSearch {
  readonly samples: number;
  readonly candidates: readonly DecisionCandidate[];
  readonly status: "inconsistent" | "unique" | "ambiguous" | "indistinguishable";
  readonly question?: {
    readonly input: Readonly<Record<string, number | boolean>>;
    readonly choices: readonly {
      readonly answer: boolean;
      readonly expressions: readonly string[];
      readonly law: string;
    }[];
  };
}

/** A sketch marker belongs to this API only. Expand it before checking any program. */
function locate(source: string) {
  const parsed = parse(source);
  if (parsed.errors.length) throw new Error(parsed.errors[0]!.message);
  const forms = toSExprMany(parsed.redTree, "sketch.lisp");
  const holes: { start: number; end: number; name: string }[] = [];
  function visit(node: SExpr) {
    if (node._tag !== "List" && node._tag !== "Vector") return;
    const [head, arg] = node.items;
    if (node._tag === "List" && head?._tag === "Sym" && head.name === "?decision" &&
        node.items.length === 2 && arg?._tag === "Sym") {
      holes.push({ start: node.loc.start, end: node.loc.end, name: arg.name });
    }
    node.items.forEach(visit);
  }
  for (const form of forms) {
    if (form._tag === "List" && form.items[0]?._tag === "Sym" && form.items[0].name === "define" &&
        form.items[3]) visit(form.items[3]);
  }
  if (holes.length !== 1) throw new Error("Use exactly one (?decision parameter) in the decision body.");
  return holes[0]!;
}

/** Enumerate a finite grammar and choose the most even split, breaking ties in grid order. */
export async function synthesizeDecision(source: string, thresholds: readonly number[]): Promise<DecisionSearch> {
  if (source.length > 8192 || !thresholds.length || thresholds.length > 4 || !thresholds.every(Number.isSafeInteger)) {
    throw new Error("Use at most 8,192 characters and one to four safe integer thresholds.");
  }
  const hole = locate(source);
  const candidates: DecisionCandidate[] = [];
  const survivors: { expression: string; decisions: boolean[] }[] = [];
  let grid: ReturnType<typeof prepareSamples> | undefined;
  for (const limit of new Set(thresholds)) {
    for (const op of [">", ">="]) {
      const expression = "(" + op + " " + hole.name + " " + limit + ")";
      const program = source.slice(0, hole.start) + expression + source.slice(hole.end);
      const plan = prepareSamples(program, thresholds, true);
      if (plan.sorts.get(hole.name) !== "Int") throw new Error("The decision must compare an Int parameter.");
      // Every threshold is seeded in every grid. Only the comparison differs.
      grid ??= plan;
      const { decisions, laws } = await plan.sample(plan.body);
      const rejected = laws.some(l => l.violation);
      candidates.push({ expression, source: program, laws, status: rejected ? "rejected" : "survived" });
      if (!rejected) survivors.push({ expression, decisions });
    }
  }
  if (!grid) throw new Error("No candidates.");
  const result = { samples: grid.inputs.length, candidates };
  if (survivors.length <= 1) return { ...result, status: survivors.length ? "unique" : "inconsistent" };
  let best = -1;
  let score = 0;
  grid.inputs.forEach((_, index) => {
    const yes = survivors.filter(s => s.decisions[index]).length;
    const split = Math.min(yes, survivors.length - yes);
    if (split > score) { score = split; best = index; }
  });
  if (best < 0) return { ...result, status: "indistinguishable" };
  const input = grid.inputs[best]!;
  const { caseLaw } = grid;
  return { ...result, status: "ambiguous", question: {
    input,
    choices: [true, false].map(answer => ({
      answer,
      expressions: survivors.filter(s => s.decisions[best] === answer).map(s => s.expression),
      law: caseLaw(input, answer),
    })),
  } };
}
