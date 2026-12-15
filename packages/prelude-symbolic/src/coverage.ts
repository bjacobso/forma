import { sha256 } from "@forma-language/core/artifact";
import { evaluate } from "@forma-language/core/engine";
import { parse, toSExprMany, type SExpr } from "@forma-language/core/reader";
import { elaborateSymbolicProgram } from "./symbolic-elaborate.js";
import { SYMBOLIC_SOURCE_HASH_VERSION } from "./symbolic-types.js";

type Input = Readonly<Record<string, number | boolean>>;

export interface CoverageEdit {
  readonly start: number;
  readonly end: number;
  readonly before: string;
  readonly after: string;
}

export interface LawSample {
  readonly name: string;
  readonly applicable: number;
  readonly violation?: Input;
}

export interface CoverageMutation {
  readonly edit: CoverageEdit;
  readonly status: "detected" | "survived" | "unchanged" | "unknown";
  readonly reason?: string;
  readonly laws: readonly LawSample[];
  readonly difference?: {
    readonly input: Input;
    readonly original: boolean;
    readonly changed: boolean;
    /** A proposal to preserve this one observed answer. The user decides whether to adopt it. */
    readonly suggestedLaw: string;
  };
}

export interface CoverageReport {
  readonly sourceHash: string;
  readonly entry: string;
  readonly samples: number;
  readonly laws: readonly LawSample[];
  readonly mutations: readonly CoverageMutation[];
}

const flip = new Map([[">", ">="], [">=", ">"], ["<", "<="], ["<=", "<"]]);

/** Mutate only comparison nodes inside the definition. Never edit contracts or comments. */
function comparisons(expr: SExpr, numbers: Set<number>, edits?: CoverageEdit[], targets: readonly number[] = []) {
  if (expr._tag === "Num") numbers.add(expr.value);
  if (expr._tag !== "List" && expr._tag !== "Vector") return;
  const [op, , right] = expr.items;
  if (edits && expr._tag === "List" && op?._tag === "Sym" && flip.has(op.name) && expr.items.length === 3) {
    edits.push({ start: op.loc.start, end: op.loc.end, before: op.name, after: flip.get(op.name)! });
    if (right?._tag === "Num" && Number.isSafeInteger(right.value)) {
      for (const value of new Set([...targets, right.value - 1, right.value + 1])) {
        if (value === right.value || !Number.isSafeInteger(value)) continue;
        edits.push({ start: right.loc.start, end: right.loc.end, before: String(right.value), after: String(value) });
        numbers.add(value);
      }
    }
  }
  for (const item of expr.items) comparisons(item, numbers, edits, targets);
}

/** Locate the single `(?decision parameter)` marker inside the decision body. */
export function locateDecisionHole(source: string): {
  readonly start: number;
  readonly end: number;
  readonly name: string;
  readonly defStart: number;
  readonly defEnd: number;
} {
  const parsed = parse(source);
  if (parsed.errors.length) throw new Error(parsed.errors[0]!.message);
  const forms = toSExprMany(parsed.redTree, "sketch.lisp");
  const holes: { start: number; end: number; name: string; defStart: number; defEnd: number }[] = [];
  function visit(node: SExpr, defLoc: { start: number; end: number }) {
    if (node._tag !== "List" && node._tag !== "Vector") return;
    const [head, arg] = node.items;
    if (node._tag === "List" && head?._tag === "Sym" && head.name === "?decision" &&
        node.items.length === 2 && arg?._tag === "Sym") {
      holes.push({ start: node.loc.start, end: node.loc.end, name: arg.name, defStart: defLoc.start, defEnd: defLoc.end });
    }
    for (const item of node.items) visit(item, defLoc);
  }
  for (const form of forms) {
    if (form._tag === "List" && form.items[0]?._tag === "Sym" && form.items[0].name === "define" && form.items[3]) {
      visit(form.items[3], form.loc);
    }
  }
  if (holes.length !== 1) throw new Error("Use exactly one (?decision parameter) in the decision body.");
  return holes[0]!;
}

/** Evaluate the same bounded inputs for every revision. Reject unsupported shapes instead of guessing. */
export function prepareSamples(source: string, thresholds: readonly number[], synthesize = false) {
  if (source.length > 8192 || thresholds.length > 4 || !thresholds.every(Number.isSafeInteger)) {
    throw new Error("Use at most 8,192 source characters and four safe integer thresholds.");
  }
  const parsed = elaborateSymbolicProgram(source);
  if (!parsed.ok) throw new Error(parsed.diagnostics[0]!.message);
  const [definition] = parsed.moduleExprs;
  if (parsed.moduleExprs.length !== 1 || definition?._tag !== "List" || definition.items.length !== 4 ||
      definition.items[0]?._tag !== "Sym" || definition.items[0].name !== "define" ||
      definition.items[1]?._tag !== "Sym" || definition.items[2]?._tag !== "Vector") {
    throw new Error("Provide one (define name [parameters] body) decision function.");
  }
  const entry = definition.items[1].name;
  const params = definition.items[2].items.map(p => {
    if (p._tag !== "Sym") throw new Error("Use simple parameter names.");
    return p.name;
  });
  const laws = parsed.obligations;
  if (!laws.length || laws.length > 8 || laws.some(l => l.kind !== "prove") ||
      new Set(laws.map(l => l.name)).size !== laws.length) {
    throw new Error("Provide one to eight uniquely named prove laws.");
  }
  const sorts = new Map<string, "Bool" | "Int">();
  for (const law of laws) for (const { name, sort } of law.vars) {
    if (!params.includes(name) || (sort.kind !== "Int" && sort.kind !== "Bool") ||
        (sorts.has(name) && sorts.get(name) !== sort.kind)) {
      throw new Error("Each law variable must match a parameter with a consistent Bool or Int type.");
    }
    sorts.set(name, sort.kind);
  }
  if (!params.length || new Set(params).size !== params.length || params.some(p => !sorts.has(p))) {
    throw new Error("Declare each distinct function parameter in at least one law's :vars.");
  }

  const numbers = new Set(synthesize ? [0, ...thresholds] : [0]);
  const edits: CoverageEdit[] = [];
  comparisons(definition.items[3]!, numbers, synthesize ? undefined : edits, thresholds);
  if (edits.length > 32) throw new Error("Reduce the decision to at most 32 mutations.");
  for (const law of laws) {
    if (law.rawWhen) comparisons(law.rawWhen, numbers);
    comparisons(law.rawHolds!, numbers);
  }
  const integers = [...new Set([...numbers].flatMap(n => [n - 1, n, n + 1]))]
    .filter(Number.isSafeInteger).sort((a, b) => a - b);
  let inputs: Input[] = [{}];
  for (const param of params) {
    const values = sorts.get(param) === "Bool" ? [false, true] : integers;
    if (inputs.length * values.length > 128) throw new Error("The input grid exceeds 128 cases.");
    inputs = inputs.flatMap(input => values.map(value => ({ ...input, [param]: value })));
  }

  const text = (expr: SExpr) => source.slice(expr.loc.start, expr.loc.end);
  const formatRows = (corpus: readonly Input[]) =>
    corpus.map(input => {
      const args = params.map(p => input[p]).join(" ");
      const clauses = laws.map(law => {
        const bindings = law.vars.map(v => v.name + " " + input[v.name]).join(" ");
        const when = law.rawWhen ? text(law.rawWhen) : "true";
        return "(let [" + bindings + "] (if " + when + " " + text(law.rawHolds!) + " nil))";
      });
      return "[(" + entry + " " + args + ") " + clauses.join(" ") + "]";
    }).join("\n");
  const defaultRows = formatRows(inputs);
  async function sample(
    body: string,
    opts?: { readonly inputs?: readonly Input[]; readonly maxProgramChars?: number; readonly stepLimit?: number },
  ) {
    const activeInputs = opts?.inputs ?? inputs;
    const rows = opts?.inputs ? formatRows(opts.inputs) : defaultRows;
    const maxChars = opts?.maxProgramChars ?? 256_000;
    const stepLimit = opts?.stepLimit ?? 100_000;
    const program = "(define implies [a b] (or (not a) b))\n" + body + "\n[" + rows + "]";
    if (program.length > maxChars) throw new Error("Expanded coverage program exceeds the evaluation budget.");
    const run = await evaluate({ source: program, stepLimit });
    if (run.diagnostics.length || !Array.isArray(run.value) || run.value.length !== activeInputs.length) {
      throw new Error(run.diagnostics[0]?.message ?? "Evaluation failed.");
    }
    const counts = laws.map<LawSample>(law => ({ name: law.name, applicable: 0 }));
    let firstViolationIndex = -1;
    let firstViolatingLaw: LawSample | undefined;
    const decisions = run.value.map((row, index): boolean => {
      if (!Array.isArray(row) || row.length !== laws.length + 1 || typeof row[0] !== "boolean") {
        throw new Error("The decision must return Bool.");
      }
      counts.forEach((current, i) => {
        const value = row[i + 1];
        if (value === null) return;
        if (typeof value !== "boolean") throw new Error("Law must return Bool.");
        // A law may bind fewer variables than the decision. Do not attribute
        // a violation to an unrelated column from the surrounding sample.
        const newlyViolated = !value && !current.violation;
        const violation = newlyViolated
          ? Object.fromEntries(laws[i]!.vars.map(v => [v.name, activeInputs[index]![v.name]!]))
          : current.violation;
        const updated: LawSample = { name: current.name, applicable: current.applicable + 1, ...(violation ? { violation } : {}) };
        counts[i] = updated;
        if (newlyViolated && firstViolationIndex < 0) {
          firstViolationIndex = index;
          firstViolatingLaw = updated;
        }
      });
      return row[0];
    });
    return { decisions, laws: counts, firstViolationIndex, firstViolatingLaw };
  }

  function caseLaw(input: Input, original: boolean) {
    const call = "(" + entry + " " + params.join(" ") + ")";
    const vars = params.map(p => ":" + p + " " + sorts.get(p)).join(" ");
    const conditions = params.map(p => "(= " + p + " " + input[p] + ")").join(" ");
    let id = laws.length + 1;
    while (laws.some(l => l.name === "keep-case-" + id)) id++;
    return "(prove keep-case-" + id + "\n  :vars {" + vars + "}\n  :when (and " +
      conditions + ")\n  :holds " + (original ? call : "(not " + call + ")") + ")";
  }
  return { entry, params, laws, definition, edits, inputs, sample, caseLaw, sorts, body: text(definition) };
}

export async function analyzeCoverage(
  source: string,
  options: { readonly thresholds?: readonly number[] } = {},
): Promise<CoverageReport> {
  const { entry, definition, edits, inputs, sample, caseLaw, body } = prepareSamples(source, options.thresholds ?? []);
  const baseline = await sample(body);
  const mutations: CoverageMutation[] = [];
  if (!baseline.laws.some(law => law.violation)) for (const candidate of edits) {
    const edit = { ...candidate, before: source.slice(candidate.start, candidate.end) };
    try {
      const revision = source.slice(definition.loc.start, edit.start) + edit.after + source.slice(edit.end, definition.loc.end);
      const changed = await sample(revision);
      const index = changed.decisions.findIndex((value, i) => value !== baseline.decisions[i]);
      const detected = changed.laws.some(l => l.violation);
      const status = detected ? "detected" : index >= 0 ? "survived" : "unchanged";
      if (index < 0) {
        mutations.push({ edit, status, laws: changed.laws });
        continue;
      }
      const input = inputs[index]!;
      const original = baseline.decisions[index]!;
      const suggestedLaw = caseLaw(input, original);
      mutations.push({ edit, status, laws: changed.laws, difference: {
        input, original, changed: changed.decisions[index]!, suggestedLaw,
      } });
    } catch (error) {
      mutations.push({ edit, status: "unknown", laws: [], reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { sourceHash: SYMBOLIC_SOURCE_HASH_VERSION + ":" + sha256(source), entry, samples: inputs.length, laws: baseline.laws, mutations };
}
