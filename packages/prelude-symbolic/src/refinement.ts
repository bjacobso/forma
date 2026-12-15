/**
 * Solver-guided counterexample-refinement search for bounded Forma decision sketches.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import type { Diagnostic } from "@forma-language/core/diagnostic";
import { evaluate } from "@forma-language/core/engine";
import type { SExpr } from "@forma-language/core/reader";
import { locateDecisionHole, prepareSamples, type LawSample } from "./coverage.js";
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

export type RefinementCandidateStatus = "refuted" | "sampled" | "supported" | "unresolved";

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

function validateBudgets(overrides?: Partial<RefinementBudgets>): RefinementBudgets {
  const resolved = {} as Record<keyof RefinementBudgets, number>;
  for (const key of Object.keys(DEFAULT_REFINEMENT_BUDGETS) as (keyof RefinementBudgets)[]) {
    const value = overrides?.[key] ?? DEFAULT_REFINEMENT_BUDGETS[key];
    const cap = REFINEMENT_BUDGET_CAPS[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > cap) {
      throw new RangeError(
        `Invalid refinement budget '${key}': expected a positive integer between 1 and ${cap}, got ${String(value)}.`,
      );
    }
    resolved[key] = value;
  }
  return Object.freeze(resolved);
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
    const value = model[v.name];
    if (!sort || !isSortValue(sort, value)) return undefined;
    out[v.name] = value;
  }
  return out;
}

function normalizeFullInput(
  input: RefinementInput,
  params: readonly string[],
  sorts: ReadonlyMap<string, "Bool" | "Int">,
): RefinementInput | undefined {
  const normalized: Record<string, number | boolean> = {};
  for (const param of params) {
    const sort = sorts.get(param);
    if (!sort || !Object.hasOwn(input, param) || !isSortValue(sort, input[param])) return undefined;
    normalized[param] = input[param]!;
  }
  return normalized;
}

function canonicalInputKey(input: RefinementInput, params: readonly string[]): string {
  return JSON.stringify(params.map((p) => input[p]));
}

async function replayFullInputViolation(
  candidateSource: string,
  entry: string,
  params: readonly string[],
  law: SymbolicObligation,
  definition: SExpr,
  fullInput: RefinementInput,
): Promise<boolean> {
  const slice = (expr: SExpr) => candidateSource.slice(expr.loc.start, expr.loc.end);
  const args = params.map((p) => String(fullInput[p])).join(" ");
  const bindings = law.vars.map((v) => `${v.name} ${String(fullInput[v.name])}`).join(" ");
  const whenSrc = law.rawWhen ? slice(law.rawWhen) : "true";
  const probe = `(define implies [a b] (or (not a) b))\n${slice(definition)}\n[(${entry} ${args}) (let [${bindings}] [${whenSrc} ${slice(law.rawHolds!)}])]`;

  const run = await evaluate({ source: probe, stepLimit: 100_000 });
  if (run.diagnostics.length || !Array.isArray(run.value) || run.value.length !== 2) return false;
  const [decision, lawPair] = run.value;
  return typeof decision === "boolean" && Array.isArray(lawPair) && lawPair.length === 2 &&
    lawPair[0] === true && lawPair[1] === false;
}

/**
 * Explicitly complete a partial-variable counterexample from existing corpus values
 * and replay the completed full input against the authored decision and law.
 */
export async function completeAndReplayWitness(
  options: CompleteAndReplayOptions,
): Promise<CompleteAndReplayResult> {
  const { candidateSource, entry, params, sorts, lawName, partialModel, corpus, maxCompletions = 32 } = options;

  const elaborated = elaborateSymbolicProgram(candidateSource);
  if (!elaborated.ok) {
    return { ok: false, reason: elaborated.diagnostics[0]?.message ?? "Candidate elaboration failed." };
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
    if (!full) return { ok: false, reason: "Model does not cover all entry parameters." };
    const replayed = await replayFullInputViolation(candidateSource, entry, params, law, definition, full);
    return replayed ? { ok: true, input: full } : { ok: false, reason: "Direct replay did not reproduce the law violation." };
  }

  let combinations: Record<string, number | boolean>[] = [{}];
  for (const param of missingParams) {
    const sort = sorts.get(param);
    if (!sort) return { ok: false, reason: `Unknown sort for missing parameter '${param}'.` };
    const values = [...new Set(corpus.map((row) => row[param]).filter((v): v is number | boolean => isSortValue(sort, v)))];
    if (values.length === 0) {
      return { ok: false, reason: `No corpus values available to complete missing parameter '${param}'.` };
    }
    const next: Record<string, number | boolean>[] = [];
    outer: for (const base of combinations) {
      for (const value of values) {
        next.push({ ...base, [param]: value });
        if (next.length >= maxCompletions) break outer;
      }
    }
    combinations = next;
  }

  for (const completion of combinations) {
    const full = normalizeFullInput({ ...completion, ...partialModel }, params, sorts);
    if (full && await replayFullInputViolation(candidateSource, entry, params, law, definition, full)) {
      return { ok: true, input: full };
    }
  }
  return { ok: false, reason: "No completed input replayed to a law violation." };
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
    async verify(obligation): Promise<BackendAnswer> {
      if (control.interrupt.reason) return { status: "unknown", reason: `Search ${control.interrupt.reason}.` };
      if (control.signal?.aborted) {
        control.interrupt.reason = "cancelled";
        return { status: "unknown", reason: "Search cancelled." };
      }
      const remainingMs = control.deadlineMs - Date.now();
      if (remainingMs <= 0) {
        control.interrupt.reason = "budget-exceeded";
        return { status: "unknown", reason: "Wall budget exceeded." };
      }

      const effectiveTimeoutMs = Math.max(1, Math.min(control.perBackendTimeoutMs, remainingMs));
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
            finish({ status: "unknown", reason: `Backend '${backend.name}' timed out after ${effectiveTimeoutMs}ms.` });
          }
        }, effectiveTimeoutMs);

        backend.verify(obligation, effectiveTimeoutMs).then(
          finish,
          (error) => finish({ status: "unknown", reason: error instanceof Error ? error.message : String(error) }),
        );
      });
    },
  };
}

interface WorkingCandidate {
  readonly expression: string;
  readonly source: string;
  readonly body: string;
  status: "active" | RefinementCandidateStatus;
  laws: readonly LawSample[];
  evidence: readonly VerificationEvidence[];
  supportedBy: readonly string[];
  refutedBy?: CandidateRefutation | undefined;
  backendChecked: boolean;
}

interface WitnessCorpus {
  readonly rows: RefinementInput[];
  readonly witnesses: RefinementInput[];
  readonly add: (input: RefinementInput) => "added" | "duplicate" | "budget-full" | "invalid";
}

function createWitnessCorpus(
  initialInputs: readonly RefinementInput[],
  params: readonly string[],
  sorts: ReadonlyMap<string, "Bool" | "Int">,
  maxAdditionalWitnesses: number,
  extraWitnesses?: readonly RefinementInput[],
): WitnessCorpus {
  const rows: RefinementInput[] = [...initialInputs];
  const seenKeys = new Set(initialInputs.map((row) => canonicalInputKey(row, params)));
  const witnesses: RefinementInput[] = [];

  const add: WitnessCorpus["add"] = (input) => {
    const normalized = normalizeFullInput(input, params, sorts);
    if (!normalized) return "invalid";
    const key = canonicalInputKey(normalized, params);
    if (seenKeys.has(key)) return "duplicate";
    if (witnesses.length >= maxAdditionalWitnesses) return "budget-full";
    seenKeys.add(key);
    rows.push(normalized);
    witnesses.push(normalized);
    return "added";
  };

  for (const extra of extraWitnesses ?? []) add(extra);
  return { rows, witnesses, add };
}

type BackendStepOutcome = "continue" | "witness-added" | "cancelled" | "budget-exceeded";

async function verifyCandidateWithBackends(
  candidate: WorkingCandidate,
  ctx: {
    readonly entry: string;
    readonly params: readonly string[];
    readonly sorts: ReadonlyMap<string, "Bool" | "Int">;
    readonly requiredLaws: readonly SymbolicObligation[];
    readonly backends: readonly VerificationBackend[];
    readonly budgets: RefinementBudgets;
    readonly signal?: AbortSignal | undefined;
    readonly deadlineMs: number;
    readonly corpus: WitnessCorpus;
    readonly diagnostics: Diagnostic[];
  },
): Promise<BackendStepOutcome> {
  if (ctx.signal?.aborted) return "cancelled";
  const remainingMs = ctx.deadlineMs - Date.now();
  if (remainingMs <= 0) return "budget-exceeded";

  const interrupt: InterruptState = {};
  const wrapped = ctx.backends.map((b) =>
    wrapBackendWithControl(b, {
      signal: ctx.signal,
      deadlineMs: ctx.deadlineMs,
      perBackendTimeoutMs: ctx.budgets.perBackendTimeoutMs,
      interrupt,
    }),
  );
  const report = await verifyWithBackends(candidate.source, wrapped, {
    timeoutMs: Math.max(1, Math.min(ctx.budgets.perBackendTimeoutMs, remainingMs)),
  });

  if (interrupt.reason === "cancelled" || ctx.signal?.aborted) return "cancelled";
  if (interrupt.reason === "budget-exceeded") return "budget-exceeded";

  candidate.evidence = report.evidence;
  candidate.backendChecked = true;
  if (report.diagnostics.length > 0) ctx.diagnostics.push(...report.diagnostics);

  const cx = report.evidence.find(
    (ev) => ev.answer.status === "counterexample" && ev.answer.revalidated === true && ev.answer.model !== undefined,
  );
  if (cx && cx.answer.status === "counterexample" && cx.answer.model) {
    const law = ctx.requiredLaws.find((o) => o.name === cx.name);
    const scalarModel = law ? extractScalarModel(cx.answer.model, law.vars, ctx.sorts) : undefined;
    let generalized = false;
    let witnessAdded = false;

    if (scalarModel) {
      const completed = await completeAndReplayWitness({
        candidateSource: candidate.source,
        entry: ctx.entry,
        params: ctx.params,
        sorts: ctx.sorts,
        lawName: cx.name,
        partialModel: scalarModel,
        corpus: ctx.corpus.rows,
      });
      if (completed.ok) {
        const added = ctx.corpus.add(completed.input);
        if (added === "added") {
          generalized = true;
          witnessAdded = true;
        } else if (added === "duplicate") {
          generalized = true;
        }
      }
    }

    candidate.status = "refuted";
    candidate.supportedBy = [];
    candidate.refutedBy = {
      source: "backend",
      backend: cx.backend,
      law: cx.name,
      model: scalarModel ?? {},
      revalidated: true,
      generalized,
    };
    return witnessAdded ? "witness-added" : "continue";
  }

  const allSupported =
    report.diagnostics.length === 0 &&
    ctx.requiredLaws.length > 0 &&
    report.evidence.length === ctx.requiredLaws.length * ctx.backends.length &&
    report.evidence.every((ev) => ev.verdict === "proven" && (ev.answer.status === "unsat" || ev.answer.status === "checked"));

  candidate.status = allSupported ? "supported" : "unresolved";
  candidate.supportedBy = allSupported ? [...new Set(ctx.backends.map((b) => b.name))] : [];
  return "continue";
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
  const deadlineMs = Date.now() + budgets.wallBudgetMs;

  if (source.length > 8192 || !thresholds.length || !thresholds.every(Number.isSafeInteger)) {
    throw new Error("Use at most 8,192 characters and at least one safe integer threshold.");
  }

  const uniqueThresholds = [...new Set(thresholds)];
  const candidateCount = uniqueThresholds.length * OPERATORS.length;
  if (candidateCount > budgets.maxCandidates) {
    throw new RangeError(`Candidate count (${candidateCount}) exceeds maxCandidates budget (${budgets.maxCandidates}).`);
  }
  if (uniqueThresholds.length > 4) {
    throw new RangeError("Use at most four distinct safe integer thresholds for sample grid generation.");
  }

  const hole = locateDecisionHole(source);
  const grammar: RefinementGrammar = { parameter: hole.name, operators: OPERATORS, thresholds: uniqueThresholds, candidateCount };
  const candidates: WorkingCandidate[] = uniqueThresholds.flatMap((limit) =>
    OPERATORS.map((op) => {
      const expression = `(${op} ${hole.name} ${limit})`;
      return {
        expression,
        source: source.slice(0, hole.start) + expression + source.slice(hole.end),
        body: source.slice(hole.defStart, hole.start) + expression + source.slice(hole.end, hole.defEnd),
        status: "active" as const,
        laws: [],
        evidence: [],
        supportedBy: [],
        backendChecked: false,
      };
    }),
  );

  const first = candidates[0];
  if (!first) throw new Error("No candidates.");

  const plan = prepareSamples(first.source, uniqueThresholds, true);
  if (plan.sorts.get(hole.name) !== "Int") {
    throw new Error("The decision must compare an Int parameter.");
  }
  if (plan.laws.length > budgets.maxLaws) {
    throw new RangeError(`Law count (${plan.laws.length}) exceeds maxLaws budget (${budgets.maxLaws}).`);
  }
  if (plan.inputs.length > budgets.maxInitialRows) {
    throw new RangeError(`Initial sample grid (${plan.inputs.length}) exceeds maxInitialRows budget (${budgets.maxInitialRows}).`);
  }

  const backends = options.backends ?? [];
  const diagnostics: Diagnostic[] = [];
  const initialSamples = plan.inputs.length;
  const corpus = createWitnessCorpus(plan.inputs, plan.params, plan.sorts, budgets.maxAdditionalWitnesses, options.extraWitnesses);

  const checkStop = (): "cancelled" | "budget-exceeded" | undefined =>
    options.signal?.aborted ? "cancelled" : Date.now() >= deadlineMs ? "budget-exceeded" : undefined;

  const buildResult = (status: RefinementStatus, rounds: number): RefinementResult => ({
    status,
    rounds,
    initialSamples,
    addedWitnesses: corpus.witnesses.length,
    witnesses: corpus.witnesses,
    candidates: candidates.map((c) => ({
      expression: c.expression,
      source: c.source,
      status: c.status === "active" ? (backends.length > 0 ? "unresolved" : "sampled") : c.status,
      laws: c.laws,
      evidence: c.evidence,
      supportedBy: c.supportedBy,
      ...(c.refutedBy ? { refutedBy: c.refutedBy } : {}),
    })),
    budgets,
    grammar,
    diagnostics,
  });

  const initialStop = checkStop();
  if (initialStop) return buildResult(initialStop, 0);

  let rounds = 0;
  let needsAnotherRound = false;

  while (rounds < budgets.maxRounds) {
    const roundStop = checkStop();
    if (roundStop) return buildResult(roundStop, rounds);

    rounds += 1;
    needsAnotherRound = false;

    // Phase A: Evaluate all non-refuted candidates on the shared corpus.
    for (const candidate of candidates) {
      if (candidate.status === "refuted") continue;
      const stop = checkStop();
      if (stop) return buildResult(stop, rounds);

      const evalResult = await plan.sample(candidate.body, {
        inputs: corpus.rows,
        maxProgramChars: 512_000,
        stepLimit: 250_000,
      });
      candidate.laws = evalResult.laws;
      if (evalResult.firstViolatingLaw?.violation) {
        candidate.status = "refuted";
        candidate.supportedBy = [];
        candidate.refutedBy = {
          source: evalResult.firstViolationIndex < initialSamples ? "sample" : "witness",
          law: evalResult.firstViolatingLaw.name,
          model: evalResult.firstViolatingLaw.violation,
          revalidated: true,
          generalized: false,
        };
      }
    }

    const remainingSurvivors = candidates.filter((c) => c.status !== "refuted");
    if (remainingSurvivors.length === 0) return buildResult("exhausted", rounds);

    if (backends.length === 0) {
      for (const survivor of remainingSurvivors) survivor.status = "sampled";
      break;
    }

    const unchecked = remainingSurvivors.filter((c) => !c.backendChecked);
    if (unchecked.length === 0) break;

    // Phase B: Verify surviving candidates with configured backends.
    for (const candidate of unchecked) {
      const outcome = await verifyCandidateWithBackends(candidate, {
        entry: plan.entry,
        params: plan.params,
        sorts: plan.sorts,
        requiredLaws: plan.laws,
        backends,
        budgets,
        signal: options.signal,
        deadlineMs,
        corpus,
        diagnostics,
      });
      if (outcome === "cancelled" || outcome === "budget-exceeded") {
        return buildResult(outcome, rounds);
      }
      if (outcome === "witness-added") {
        if (!candidates.some((c) => c.status !== "refuted")) return buildResult("exhausted", rounds);
        needsAnotherRound = true;
        break;
      }
    }

    if (!needsAnotherRound) break;
  }

  const finalSurvivors = candidates.filter((c) => c.status !== "refuted");
  if (finalSurvivors.length === 0) return buildResult("exhausted", rounds);
  if (needsAnotherRound) return buildResult("budget-exceeded", rounds);
  if (backends.length === 0) return buildResult(finalSurvivors.length === 1 ? "sampled" : "ambiguous", rounds);
  if (finalSurvivors.some((c) => c.status !== "supported")) return buildResult("unresolved", rounds);
  return buildResult(finalSurvivors.length === 1 ? "supported" : "ambiguous", rounds);
}
