/**
 * Solver-guided counterexample-refinement search for bounded Forma decision sketches.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import type { Diagnostic } from "@forma-language/core/diagnostic";
import { evaluate } from "@forma-language/core/engine";
import { parse, toSExprMany, type SExpr } from "@forma-language/core/reader";
import { prepareSamples, type LawSample } from "./coverage.js";
import { elaborateSymbolicProgram } from "./symbolic-elaborate.js";
import type { SymbolicModel, SymbolicObligation } from "./symbolic-types.js";
import {
  verifyWithBackends,
  type BackendAnswer,
  type VerificationBackend,
  type VerificationEvidence,
} from "./verification.js";

export type RefinementInput = Readonly<Record<string, number | boolean>>;

export interface RefinementBudgets {
  readonly maxCandidates: number;
  readonly maxLaws: number;
  readonly maxRounds: number;
  readonly maxInitialRows: number;
  readonly maxAdditionalWitnesses: number;
  readonly perBackendTimeoutMs: number;
  readonly wallBudgetMs: number;
}

export const DEFAULT_REFINEMENT_BUDGETS: RefinementBudgets = Object.freeze({
  maxCandidates: 8,
  maxLaws: 8,
  maxRounds: 8,
  maxInitialRows: 128,
  maxAdditionalWitnesses: 32,
  perBackendTimeoutMs: 5000,
  wallBudgetMs: 60000,
});

const REFINEMENT_BUDGET_CAPS: Readonly<RefinementBudgets> = Object.freeze({
  maxCandidates: 64,
  maxLaws: 32,
  maxRounds: 64,
  maxInitialRows: 1024,
  maxAdditionalWitnesses: 256,
  perBackendTimeoutMs: 300_000,
  wallBudgetMs: 600_000,
});

export interface RefinementOptions {
  readonly backends?: readonly VerificationBackend[] | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly budgets?: Partial<RefinementBudgets> | undefined;
  readonly extraWitnesses?: readonly RefinementInput[] | undefined;
}

export type RefinementCandidateStatus =
  | "refuted"
  | "sampled"
  | "supported"
  | "unresolved";

export type RefinementStatus =
  | "supported"
  | "sampled"
  | "ambiguous"
  | "unresolved"
  | "exhausted"
  | "cancelled"
  | "budget-exceeded";

export interface CandidateRefutation {
  readonly source: "sample" | "witness" | "backend";
  readonly backend?: string | undefined;
  readonly law: string;
  readonly model: RefinementInput;
  readonly revalidated: boolean;
  readonly generalized: boolean;
}

export interface RefinementCandidate {
  readonly expression: string;
  readonly source: string;
  readonly status: RefinementCandidateStatus;
  readonly laws: readonly LawSample[];
  readonly evidence: readonly VerificationEvidence[];
  readonly supportedBy: readonly string[];
  readonly refutedBy?: CandidateRefutation | undefined;
}

export interface RefinementGrammar {
  readonly parameter: string;
  readonly operators: readonly (">" | ">=")[];
  readonly thresholds: readonly number[];
  readonly candidateCount: number;
}

export interface RefinementResult {
  readonly status: RefinementStatus;
  readonly rounds: number;
  readonly initialSamples: number;
  readonly addedWitnesses: number;
  readonly witnesses: readonly RefinementInput[];
  readonly candidates: readonly RefinementCandidate[];
  readonly budgets: RefinementBudgets;
  readonly grammar: RefinementGrammar;
  readonly diagnostics: readonly Diagnostic[];
}

export interface CompleteAndReplayOptions {
  readonly candidateSource: string;
  readonly entry: string;
  readonly params: readonly string[];
  readonly sorts: ReadonlyMap<string, "Bool" | "Int">;
  readonly lawName: string;
  readonly partialModel: RefinementInput;
  readonly corpus: readonly RefinementInput[];
  readonly maxCompletions?: number | undefined;
}

export type CompleteAndReplayResult =
  | { readonly ok: true; readonly input: RefinementInput }
  | { readonly ok: false; readonly reason: string };

const OPERATORS: readonly (">" | ">=")[] = Object.freeze([">", ">="]);

function validateBudgets(
  overrides?: Partial<RefinementBudgets>,
): RefinementBudgets {
  const keys = Object.keys(
    DEFAULT_REFINEMENT_BUDGETS,
  ) as (keyof RefinementBudgets)[];
  const resolved = {} as Record<keyof RefinementBudgets, number>;

  for (const key of keys) {
    const raw = overrides?.[key];
    const value = raw === undefined ? DEFAULT_REFINEMENT_BUDGETS[key] : raw;
    const cap = REFINEMENT_BUDGET_CAPS[key];
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > cap
    ) {
      throw new RangeError(
        `Invalid refinement budget '${key}': expected a positive integer between 1 and ${cap}, got ${String(value)}.`,
      );
    }
    resolved[key] = value;
  }

  return Object.freeze(resolved as RefinementBudgets);
}

/** Locate the single `(?decision parameter)` marker inside the decision body. */
function locateDecisionHole(source: string): {
  readonly start: number;
  readonly end: number;
  readonly name: string;
} {
  const parsed = parse(source);
  if (parsed.errors.length) {
    throw new Error(parsed.errors[0]!.message);
  }
  const forms = toSExprMany(parsed.redTree, "sketch.lisp");
  const holes: { start: number; end: number; name: string }[] = [];

  function visit(node: SExpr): void {
    if (node._tag !== "List" && node._tag !== "Vector") return;
    const [head, arg] = node.items;
    if (
      node._tag === "List" &&
      head?._tag === "Sym" &&
      head.name === "?decision" &&
      node.items.length === 2 &&
      arg?._tag === "Sym"
    ) {
      holes.push({ start: node.loc.start, end: node.loc.end, name: arg.name });
    }
    node.items.forEach(visit);
  }

  for (const form of forms) {
    if (
      form._tag === "List" &&
      form.items[0]?._tag === "Sym" &&
      form.items[0].name === "define" &&
      form.items[3]
    ) {
      visit(form.items[3]);
    }
  }

  if (holes.length !== 1) {
    throw new Error(
      "Use exactly one (?decision parameter) in the decision body.",
    );
  }
  return holes[0]!;
}

function isSortValue(sort: "Bool" | "Int", value: unknown): value is number | boolean {
  return sort === "Bool"
    ? typeof value === "boolean"
    : typeof value === "number" && Number.isSafeInteger(value);
}

function extractScalarModel(
  model: SymbolicModel,
  lawVars: SymbolicObligation["vars"],
  sorts: ReadonlyMap<string, "Bool" | "Int">,
): RefinementInput | undefined {
  const out: Record<string, number | boolean> = {};
  for (const v of lawVars) {
    const sort = sorts.get(v.name);
    if (!sort) return undefined;
    const value = model[v.name];
    if (!isSortValue(sort, value)) return undefined;
    out[v.name] = value;
  }
  return out;
}

function canonicalInputKey(
  input: RefinementInput,
  params: readonly string[],
): string {
  return JSON.stringify(params.map((p) => input[p]));
}

function normalizeFullInput(
  input: RefinementInput,
  params: readonly string[],
  sorts: ReadonlyMap<string, "Bool" | "Int">,
): RefinementInput | undefined {
  const normalized: Record<string, number | boolean> = {};
  for (const param of params) {
    const sort = sorts.get(param);
    if (!sort || !Object.hasOwn(input, param)) return undefined;
    const value = input[param];
    if (!isSortValue(sort, value)) return undefined;
    normalized[param] = value;
  }
  return normalized;
}

function formatScalar(value: number | boolean): string {
  return typeof value === "boolean" ? (value ? "true" : "false") : String(value);
}

async function evaluateCandidateOnCorpus(
  candidateSource: string,
  entry: string,
  params: readonly string[],
  corpus: readonly RefinementInput[],
): Promise<{
  readonly decisions: readonly boolean[];
  readonly laws: readonly LawSample[];
  readonly firstViolationIndex: number;
  readonly firstViolatingLaw?: LawSample | undefined;
}> {
  const elaborated = elaborateSymbolicProgram(candidateSource);
  if (!elaborated.ok) {
    throw new Error(
      elaborated.diagnostics[0]?.message ?? "Candidate elaboration failed.",
    );
  }
  const definition = elaborated.moduleExprs[0];
  if (!definition) {
    throw new Error("Expected a single decision definition.");
  }
  const laws = elaborated.obligations;
  const slice = (expr: SExpr) =>
    candidateSource.slice(expr.loc.start, expr.loc.end);

  const rows = corpus
    .map((input) => {
      const args = params.map((p) => formatScalar(input[p]!)).join(" ");
      const clauses = laws.map((law) => {
        const bindings = law.vars
          .map((v) => `${v.name} ${formatScalar(input[v.name]!)}`)
          .join(" ");
        const when = law.rawWhen ? slice(law.rawWhen) : "true";
        const holds = slice(law.rawHolds!);
        return `(let [${bindings}] (if ${when} ${holds} nil))`;
      });
      return `[(${entry} ${args}) ${clauses.join(" ")}]`;
    })
    .join("\n");

  const program = `(define implies [a b] (or (not a) b))\n${slice(definition)}\n[${rows}]`;
  if (program.length > 512_000) {
    throw new Error(
      "Expanded refinement corpus program exceeds the evaluation budget.",
    );
  }

  const run = await evaluate({ source: program, stepLimit: 250_000 });
  if (
    run.diagnostics.length ||
    !Array.isArray(run.value) ||
    run.value.length !== corpus.length
  ) {
    throw new Error(run.diagnostics[0]?.message ?? "Corpus evaluation failed.");
  }

  const counts: LawSample[] = laws.map((law) => ({
    name: law.name,
    applicable: 0,
  }));
  let firstViolationIndex = -1;
  let firstViolatingLaw: LawSample | undefined;

  const decisions = run.value.map((row, index): boolean => {
    if (
      !Array.isArray(row) ||
      row.length !== laws.length + 1 ||
      typeof row[0] !== "boolean"
    ) {
      throw new Error("The decision must return Bool.");
    }
    counts.forEach((current, i) => {
      const value = row[i + 1];
      if (value === null) return;
      if (typeof value !== "boolean") {
        throw new Error("Law must return Bool.");
      }
      const newlyViolated = !value && !current.violation;
      const violation = newlyViolated
        ? Object.fromEntries(
            laws[i]!.vars.map((v) => [v.name, corpus[index]![v.name]!]),
          )
        : current.violation;
      const updated: LawSample = {
        name: current.name,
        applicable: current.applicable + 1,
        ...(violation ? { violation } : {}),
      };
      counts[i] = updated;
      if (newlyViolated && firstViolationIndex < 0) {
        firstViolationIndex = index;
        firstViolatingLaw = updated;
      }
    });
    return row[0];
  });

  return {
    decisions,
    laws: counts,
    firstViolationIndex,
    firstViolatingLaw,
  };
}

async function replayFullInputViolation(
  candidateSource: string,
  entry: string,
  params: readonly string[],
  law: SymbolicObligation,
  definition: SExpr,
  fullInput: RefinementInput,
): Promise<boolean> {
  const slice = (expr: SExpr) =>
    candidateSource.slice(expr.loc.start, expr.loc.end);
  const args = params.map((p) => formatScalar(fullInput[p]!)).join(" ");
  const bindings = law.vars
    .map((v) => `${v.name} ${formatScalar(fullInput[v.name]!)}`)
    .join(" ");
  const whenSrc = law.rawWhen ? slice(law.rawWhen) : "true";
  const holdsSrc = slice(law.rawHolds!);

  const probe = `(define implies [a b] (or (not a) b))
${slice(definition)}
[(${entry} ${args}) (let [${bindings}] [${whenSrc} ${holdsSrc}])]`;

  const run = await evaluate({ source: probe, stepLimit: 100_000 });
  if (run.diagnostics.length || !Array.isArray(run.value) || run.value.length !== 2) {
    return false;
  }
  const [decision, lawPair] = run.value;
  if (typeof decision !== "boolean" || !Array.isArray(lawPair) || lawPair.length !== 2) {
    return false;
  }
  return lawPair[0] === true && lawPair[1] === false;
}

/**
 * Explicitly complete a partial-variable counterexample from existing corpus values
 * and replay the completed full input against the authored decision and law.
 */
export async function completeAndReplayWitness(
  options: CompleteAndReplayOptions,
): Promise<CompleteAndReplayResult> {
  const {
    candidateSource,
    entry,
    params,
    sorts,
    lawName,
    partialModel,
    corpus,
    maxCompletions = 32,
  } = options;

  const elaborated = elaborateSymbolicProgram(candidateSource);
  if (!elaborated.ok) {
    return {
      ok: false,
      reason: elaborated.diagnostics[0]?.message ?? "Candidate elaboration failed.",
    };
  }
  const definition = elaborated.moduleExprs[0];
  const law = elaborated.obligations.find((o) => o.name === lawName);
  if (!definition || !law) {
    return { ok: false, reason: `Law '${lawName}' not found in candidate.` };
  }

  for (const [k, v] of Object.entries(partialModel)) {
    const sort = sorts.get(k);
    if (!sort || !isSortValue(sort, v)) {
      return { ok: false, reason: `Model value for '${k}' is outside declared domain.` };
    }
  }

  const missingParams = params.filter((p) => !Object.hasOwn(partialModel, p));
  if (missingParams.length === 0) {
    const full = normalizeFullInput(partialModel, params, sorts);
    if (!full) {
      return { ok: false, reason: "Model does not cover all entry parameters." };
    }
    const replayed = await replayFullInputViolation(
      candidateSource,
      entry,
      params,
      law,
      definition,
      full,
    );
    return replayed
      ? { ok: true, input: full }
      : { ok: false, reason: "Direct replay did not reproduce the law violation." };
  }

  // Gather distinct candidate values for each missing parameter from existing corpus rows.
  const valuePools: (number | boolean)[][] = [];
  for (const param of missingParams) {
    const sort = sorts.get(param);
    if (!sort) {
      return { ok: false, reason: `Unknown sort for missing parameter '${param}'.` };
    }
    const seen = new Set<number | boolean>();
    const values: (number | boolean)[] = [];
    for (const row of corpus) {
      const val = row[param];
      if (isSortValue(sort, val) && !seen.has(val)) {
        seen.add(val);
        values.push(val);
      }
    }
    if (values.length === 0) {
      return {
        ok: false,
        reason: `No corpus values available to complete missing parameter '${param}'.`,
      };
    }
    valuePools.push(values);
  }

  // Bounded cartesian enumeration of completions.
  let combinations: Record<string, number | boolean>[] = [{}];
  for (let i = 0; i < missingParams.length; i++) {
    const param = missingParams[i]!;
    const pool = valuePools[i]!;
    const next: Record<string, number | boolean>[] = [];
    for (const base of combinations) {
      for (const value of pool) {
        next.push({ ...base, [param]: value });
        if (next.length >= maxCompletions) break;
      }
      if (next.length >= maxCompletions) break;
    }
    combinations = next;
  }

  for (const completion of combinations) {
    const merged: Record<string, number | boolean> = {
      ...completion,
      ...partialModel,
    };
    const full = normalizeFullInput(merged, params, sorts);
    if (!full) continue;
    const replayed = await replayFullInputViolation(
      candidateSource,
      entry,
      params,
      law,
      definition,
      full,
    );
    if (replayed) {
      return { ok: true, input: full };
    }
  }

  return {
    ok: false,
    reason: "No completed input replayed to a law violation.",
  };
}

interface InterruptState {
  reason?: "cancelled" | "budget-exceeded" | undefined;
}

function wrapBackendWithControl(
  backend: VerificationBackend,
  control: {
    readonly signal?: AbortSignal | undefined;
    readonly deadlineMs: number;
    readonly perBackendTimeoutMs: number;
    readonly interrupt: InterruptState;
  },
): VerificationBackend {
  return {
    name: backend.name,
    translator: backend.translator,
    assumptions: backend.assumptions,
    async verify(obligation, _timeoutMs): Promise<BackendAnswer> {
      if (control.interrupt.reason) {
        return { status: "unknown", reason: `Search ${control.interrupt.reason}.` };
      }
      if (control.signal?.aborted) {
        control.interrupt.reason = "cancelled";
        return { status: "unknown", reason: "Search cancelled." };
      }
      const remainingMs = control.deadlineMs - Date.now();
      if (remainingMs <= 0) {
        control.interrupt.reason = "budget-exceeded";
        return { status: "unknown", reason: "Wall budget exceeded." };
      }

      const effectiveTimeoutMs = Math.max(
        1,
        Math.min(control.perBackendTimeoutMs, remainingMs),
      );
      const wallHitsFirst = remainingMs <= control.perBackendTimeoutMs;

      return await new Promise<BackendAnswer>((resolve) => {
        let settled = false;
        const finish = (answer: BackendAnswer) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          control.signal?.removeEventListener("abort", onAbort);
          resolve(answer);
        };

        const onAbort = () => {
          control.interrupt.reason = "cancelled";
          finish({ status: "unknown", reason: "Search cancelled." });
        };

        control.signal?.addEventListener("abort", onAbort, { once: true });

        const timer = setTimeout(() => {
          if (wallHitsFirst) {
            control.interrupt.reason = "budget-exceeded";
            finish({ status: "unknown", reason: "Wall budget exceeded." });
          } else {
            finish({
              status: "unknown",
              reason: `Backend '${backend.name}' timed out after ${effectiveTimeoutMs}ms.`,
            });
          }
        }, effectiveTimeoutMs);

        backend
          .verify(obligation, effectiveTimeoutMs)
          .then(
            (answer) => finish(answer),
            (error) =>
              finish({
                status: "unknown",
                reason: error instanceof Error ? error.message : String(error),
              }),
          );
      });
    },
  };
}

interface WorkingCandidate {
  readonly expression: string;
  readonly source: string;
  status: "active" | RefinementCandidateStatus;
  laws: readonly LawSample[];
  evidence: readonly VerificationEvidence[];
  supportedBy: readonly string[];
  refutedBy?: CandidateRefutation | undefined;
  backendChecked: boolean;
}

/**
 * Opt-in asynchronous solver-guided counterexample-refinement search over
 * bounded comparison sketches.
 */
export async function refineDecisionSearch(
  source: string,
  thresholds: readonly number[],
  options: RefinementOptions = {},
): Promise<RefinementResult> {
  const budgets = validateBudgets(options.budgets);
  const startTime = Date.now();
  const deadlineMs = startTime + budgets.wallBudgetMs;

  if (
    source.length > 8192 ||
    !thresholds.length ||
    !thresholds.every(Number.isSafeInteger)
  ) {
    throw new Error(
      "Use at most 8,192 characters and at least one safe integer threshold.",
    );
  }

  const uniqueThresholds = [...new Set(thresholds)];
  const candidateCount = uniqueThresholds.length * OPERATORS.length;
  if (candidateCount > budgets.maxCandidates) {
    throw new RangeError(
      `Candidate count (${candidateCount}) exceeds maxCandidates budget (${budgets.maxCandidates}).`,
    );
  }
  if (uniqueThresholds.length > 4) {
    throw new RangeError(
      "Use at most four distinct safe integer thresholds for sample grid generation.",
    );
  }

  const hole = locateDecisionHole(source);
  const grammar: RefinementGrammar = {
    parameter: hole.name,
    operators: OPERATORS,
    thresholds: uniqueThresholds,
    candidateCount,
  };

  const candidates: WorkingCandidate[] = [];
  for (const limit of uniqueThresholds) {
    for (const op of OPERATORS) {
      const expression = `(${op} ${hole.name} ${limit})`;
      const candidateSource =
        source.slice(0, hole.start) + expression + source.slice(hole.end);
      candidates.push({
        expression,
        source: candidateSource,
        status: "active",
        laws: [],
        evidence: [],
        supportedBy: [],
        backendChecked: false,
      });
    }
  }

  const first = candidates[0];
  if (!first) {
    throw new Error("No candidates.");
  }

  const plan = prepareSamples(first.source, uniqueThresholds, true);
  if (plan.sorts.get(hole.name) !== "Int") {
    throw new Error("The decision must compare an Int parameter.");
  }

  const elaboratedFirst = elaborateSymbolicProgram(first.source);
  if (!elaboratedFirst.ok) {
    throw new Error(
      elaboratedFirst.diagnostics[0]?.message ?? "Program elaboration failed.",
    );
  }

  const requiredLaws = elaboratedFirst.obligations;
  if (requiredLaws.length > budgets.maxLaws) {
    throw new RangeError(
      `Law count (${requiredLaws.length}) exceeds maxLaws budget (${budgets.maxLaws}).`,
    );
  }
  if (plan.inputs.length > budgets.maxInitialRows) {
    throw new RangeError(
      `Initial sample grid (${plan.inputs.length}) exceeds maxInitialRows budget (${budgets.maxInitialRows}).`,
    );
  }

  const defExpr = elaboratedFirst.moduleExprs[0]!;
  if (defExpr._tag !== "List" || defExpr.items[2]?._tag !== "Vector") {
    throw new Error("Expected a single (define name [parameters] body) form.");
  }
  const params = defExpr.items[2].items.map((p) => {
    if (p._tag !== "Sym") throw new Error("Use simple parameter names.");
    return p.name;
  });
  const entry = plan.entry;
  const sorts = plan.sorts;
  const backends = options.backends ?? [];
  const diagnostics: Diagnostic[] = [];

  // Initialize shared deduplicated corpus.
  const corpus: RefinementInput[] = [...plan.inputs];
  const initialSamples = plan.inputs.length;
  const seenKeys = new Set<string>(
    plan.inputs.map((row) => canonicalInputKey(row, params)),
  );
  const witnesses: RefinementInput[] = [];

  const addWitness = (
    input: RefinementInput,
  ): "added" | "duplicate" | "budget-full" | "invalid" => {
    const normalized = normalizeFullInput(input, params, sorts);
    if (!normalized) return "invalid";
    const key = canonicalInputKey(normalized, params);
    if (seenKeys.has(key)) return "duplicate";
    if (witnesses.length >= budgets.maxAdditionalWitnesses) {
      return "budget-full";
    }
    seenKeys.add(key);
    corpus.push(normalized);
    witnesses.push(normalized);
    return "added";
  };

  if (options.extraWitnesses) {
    for (const extra of options.extraWitnesses) {
      addWitness(extra);
    }
  }

  const finalizeCandidates = (): readonly RefinementCandidate[] =>
    candidates.map((c) => {
      const resolvedStatus: RefinementCandidateStatus =
        c.status === "active"
          ? backends.length > 0
            ? "unresolved"
            : "sampled"
          : c.status;
      return {
        expression: c.expression,
        source: c.source,
        status: resolvedStatus,
        laws: c.laws,
        evidence: c.evidence,
        supportedBy: c.supportedBy,
        ...(c.refutedBy ? { refutedBy: c.refutedBy } : {}),
      };
    });

  const buildResult = (
    status: RefinementStatus,
    rounds: number,
  ): RefinementResult => ({
    status,
    rounds,
    initialSamples,
    addedWitnesses: witnesses.length,
    witnesses,
    candidates: finalizeCandidates(),
    budgets,
    grammar,
    diagnostics,
  });

  if (options.signal?.aborted) {
    return buildResult("cancelled", 0);
  }
  if (Date.now() >= deadlineMs) {
    return buildResult("budget-exceeded", 0);
  }

  let rounds = 0;
  let needsAnotherRound = false;

  while (rounds < budgets.maxRounds) {
    if (options.signal?.aborted) {
      return buildResult("cancelled", rounds);
    }
    if (Date.now() >= deadlineMs) {
      return buildResult("budget-exceeded", rounds);
    }

    rounds += 1;
    needsAnotherRound = false;

    // Phase A: Evaluate all non-refuted candidates on the shared corpus.
    for (const candidate of candidates) {
      if (candidate.status === "refuted") continue;
      if (options.signal?.aborted) {
        return buildResult("cancelled", rounds);
      }
      if (Date.now() >= deadlineMs) {
        return buildResult("budget-exceeded", rounds);
      }

      const evalResult = await evaluateCandidateOnCorpus(
        candidate.source,
        entry,
        params,
        corpus,
      );
      candidate.laws = evalResult.laws;
      if (evalResult.firstViolatingLaw?.violation) {
        candidate.status = "refuted";
        candidate.supportedBy = [];
        candidate.refutedBy = {
          source:
            evalResult.firstViolationIndex < initialSamples
              ? "sample"
              : "witness",
          law: evalResult.firstViolatingLaw.name,
          model: evalResult.firstViolatingLaw.violation,
          revalidated: true,
          generalized: false,
        };
      }
    }

    const activeOrUnchecked = candidates.filter(
      (c) => c.status !== "refuted" && !c.backendChecked,
    );
    const remainingSurvivors = candidates.filter((c) => c.status !== "refuted");

    if (remainingSurvivors.length === 0) {
      return buildResult("exhausted", rounds);
    }

    if (backends.length === 0) {
      for (const survivor of remainingSurvivors) {
        survivor.status = "sampled";
      }
      break;
    }

    if (activeOrUnchecked.length === 0) {
      break;
    }

    // Phase B: Verify surviving candidates with configured backends.
    for (const candidate of activeOrUnchecked) {
      if (options.signal?.aborted) {
        return buildResult("cancelled", rounds);
      }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        return buildResult("budget-exceeded", rounds);
      }

      const interrupt: InterruptState = {};
      const wrappedBackends = backends.map((b) =>
        wrapBackendWithControl(b, {
          signal: options.signal,
          deadlineMs,
          perBackendTimeoutMs: budgets.perBackendTimeoutMs,
          interrupt,
        }),
      );

      const effectiveTimeoutMs = Math.max(
        1,
        Math.min(budgets.perBackendTimeoutMs, remainingMs),
      );

      const report = await verifyWithBackends(
        candidate.source,
        wrappedBackends,
        { timeoutMs: effectiveTimeoutMs },
      );

      if (interrupt.reason === "cancelled" || options.signal?.aborted) {
        return buildResult("cancelled", rounds);
      }
      if (interrupt.reason === "budget-exceeded") {
        return buildResult("budget-exceeded", rounds);
      }

      candidate.evidence = report.evidence;
      candidate.backendChecked = true;
      if (report.diagnostics.length > 0) {
        diagnostics.push(...report.diagnostics);
      }

      const revalidatedCx = report.evidence.find(
        (
          ev,
        ): ev is VerificationEvidence & {
          readonly answer: {
            readonly status: "counterexample";
            readonly model: SymbolicModel;
            readonly revalidated: true;
          };
        } =>
          ev.answer.status === "counterexample" &&
          ev.answer.revalidated === true &&
          ev.answer.model !== undefined,
      );

      if (revalidatedCx) {
        const lawObligation = requiredLaws.find(
          (o) => o.name === revalidatedCx.name,
        );
        const scalarModel = lawObligation
          ? extractScalarModel(
              revalidatedCx.answer.model,
              lawObligation.vars,
              sorts,
            )
          : undefined;

        let generalized = false;
        let witnessAdded = false;

        if (scalarModel) {
          const completed = await completeAndReplayWitness({
            candidateSource: candidate.source,
            entry,
            params,
            sorts,
            lawName: revalidatedCx.name,
            partialModel: scalarModel,
            corpus,
          });

          if (completed.ok) {
            const addedStatus = addWitness(completed.input);
            if (addedStatus === "added") {
              generalized = true;
              witnessAdded = true;
            } else if (addedStatus === "duplicate") {
              generalized = true;
            }
            // If "budget-full" or "invalid", retain local refutation only (generalized = false).
          }
        }

        candidate.status = "refuted";
        candidate.supportedBy = [];
        candidate.refutedBy = {
          source: "backend",
          backend: revalidatedCx.backend,
          law: revalidatedCx.name,
          model: scalarModel ?? {},
          revalidated: true,
          generalized,
        };

        if (witnessAdded) {
          // Retest remaining surviving candidates against the newly added witness in the next round.
          const stillSurviving = candidates.some((c) => c.status !== "refuted");
          if (!stillSurviving) {
            return buildResult("exhausted", rounds);
          }
          needsAnotherRound = true;
          break;
        }
        continue;
      }

      // No counterexample found for this candidate: check whether ALL required laws
      // were supported by ALL specified backends with 0 inconclusive/refuted rows.
      const expectedEvidenceCount = requiredLaws.length * backends.length;
      const allSupported =
        report.diagnostics.length === 0 &&
        requiredLaws.length > 0 &&
        report.evidence.length === expectedEvidenceCount &&
        report.evidence.every(
          (ev) =>
            ev.answer.status === "unsat" || ev.answer.status === "checked",
        );

      if (allSupported) {
        candidate.status = "supported";
        candidate.supportedBy = [...new Set(backends.map((b) => b.name))];
      } else {
        candidate.status = "unresolved";
        candidate.supportedBy = [];
      }
    }

    if (!needsAnotherRound) {
      break;
    }
  }

  const finalSurvivors = candidates.filter((c) => c.status !== "refuted");
  if (finalSurvivors.length === 0) {
    return buildResult("exhausted", rounds);
  }

  if (needsAnotherRound) {
    return buildResult("budget-exceeded", rounds);
  }

  if (backends.length === 0) {
    return buildResult(
      finalSurvivors.length === 1 ? "sampled" : "ambiguous",
      rounds,
    );
  }

  if (finalSurvivors.some((c) => c.status !== "supported")) {
    return buildResult("unresolved", rounds);
  }

  return buildResult(
    finalSurvivors.length === 1 ? "supported" : "ambiguous",
    rounds,
  );
}
