/**
 * Bounded semantic witness discovery and replay-verified shrinking
 * (RFC 0031, Wave 4A).
 *
 * Browser-safe: contains ZERO `node:*` imports.
 * Discovers distinguishing inputs between two pinned revisions under a
 * deterministic case budget, shrinks any found witness ONLY while replaying
 * through `SemanticRunner` confirms the behavioral difference persists, and
 * explicitly disclaims global minimality and global equivalence.
 */
import { canonicalJson } from "@forma-language/core/prelude-sdk";
import { compareRevisions, SemanticCompareError } from "./compare.js";
import {
  SEMANTIC_MAX_LIMITS,
  SEMANTIC_MAX_VALUE_DEPTH,
  SEMANTIC_REPORT_VERSION,
  typedValueToCanonicalJson,
  validateSemanticLimits,
  validateTypedValue,
  type CapturedGraph,
  type SemanticCase,
  type SemanticCompareReport,
  type SemanticComparisonStatus,
  type SemanticLimits,
  type SemanticObservation,
  type SemanticOutcome,
  type SemanticRevisionHandle,
  type SemanticRunner,
  type SemanticTypedValue,
} from "./contract.js";
import { semanticOutcomesEqual } from "./equality.js";
import {
  generateBoundaryCases,
  type ExtractedBoundary,
  type ModuleParseNote,
  type SemanticValueDomain,
} from "./generate.js";

// ---------------------------------------------------------------------------
// Constants & public types
// ---------------------------------------------------------------------------

export const SEMANTIC_DISTINGUISH_STRATEGY = "boundary-cartesian-v1" as const;
export const DEFAULT_MAX_SHRINK_STEPS = 32 as const;
export const MAX_SHRINK_STEPS = 128 as const;

export interface SemanticDistinguishRequest {
  readonly left: SemanticRevisionHandle;
  readonly right: SemanticRevisionHandle;
  readonly leftGraph: CapturedGraph;
  readonly rightGraph: CapturedGraph;
  readonly observation: SemanticObservation;
  readonly argDomains: readonly SemanticValueDomain[];
  readonly suppliedCases?: readonly SemanticCase[] | undefined;
  readonly formatCaseId?: ((args: readonly SemanticTypedValue[], index: number) => string) | undefined;
  readonly limits?: Partial<SemanticLimits> | undefined;
  readonly maxGeneratedCases?: number | undefined;
  /** Default: true. Shrinks a found witness only while replay confirms the difference. */
  readonly shrink?: boolean | undefined;
  readonly maxShrinkSteps?: number | undefined;
}

export interface ObservedWitness {
  readonly caseId: string;
  readonly originalCaseId: string;
  readonly args: readonly SemanticTypedValue[];
  readonly left: SemanticOutcome;
  readonly right: SemanticOutcome;
  readonly shrunk: boolean;
  readonly shrinkSteps: number;
}

export interface SemanticDistinguishReport {
  readonly version: typeof SEMANTIC_REPORT_VERSION;
  readonly scope: "generated";
  readonly status: SemanticComparisonStatus;
  readonly report: SemanticCompareReport;
  readonly smallestObservedWitness: ObservedWitness | null;
  readonly extractedBoundaries: readonly ExtractedBoundary[];
  readonly generatedCases: readonly SemanticCase[];
  readonly totalCandidateSpace: number;
  readonly budgetExhausted: boolean;
  readonly nonIntegerComparisons: number;
  readonly parseErrors: readonly ModuleParseNote[];
  readonly disclaimer: string;
}

// ---------------------------------------------------------------------------
// Deterministic witness size & domain-preserving shrink candidates
// ---------------------------------------------------------------------------

function normalizeZero(n: number): number {
  return Object.is(n, -0) ? 0 : n;
}

function canonicalArgsKey(args: readonly SemanticTypedValue[]): string {
  return canonicalJson(args.map(typedValueToCanonicalJson));
}

function valueComplexity(value: SemanticTypedValue, depth = 0): number {
  if (depth > SEMANTIC_MAX_VALUE_DEPTH) {
    throw new SemanticCompareError({
      code: "semantic/limit-exceeded",
      message: `Typed value nesting depth exceeds maximum (${SEMANTIC_MAX_VALUE_DEPTH})`,
    });
  }
  switch (value.kind) {
    case "nil":
    case "none":
      return 0;
    case "bool":
      return value.value ? 1 : 0;
    case "int":
      // Prefer smaller magnitude; slight preference for non-negative over negative of same magnitude.
      return Math.abs(value.value) * 2 + (value.value < 0 ? 1 : 0);
    case "float":
      return Math.abs(value.value) * 2 + (value.value < 0 ? 1 : 0);
    case "string":
    case "keyword":
    case "symbol":
      return value.value.length;
    case "some":
      return 1 + valueComplexity(value.value, depth + 1);
    case "variant":
      return 1 + (value.payload !== undefined ? valueComplexity(value.payload, depth + 1) : 0);
    case "list":
    case "vector": {
      let sum = 1 + value.items.length;
      for (const item of value.items) {
        sum += valueComplexity(item, depth + 1);
      }
      return sum;
    }
    case "record": {
      let sum = 1 + value.entries.length;
      for (const entry of value.entries) {
        sum += valueComplexity(entry.value, depth + 1);
      }
      return sum;
    }
    case "map": {
      let sum = 1 + value.entries.length;
      for (const entry of value.entries) {
        sum += valueComplexity(entry.key, depth + 1) + valueComplexity(entry.value, depth + 1);
      }
      return sum;
    }
  }
}

function argsComplexity(args: readonly SemanticTypedValue[]): number {
  let total = 0;
  for (const arg of args) {
    total += valueComplexity(arg);
  }
  return total;
}

function compareArgsOrder(
  a: readonly SemanticTypedValue[],
  b: readonly SemanticTypedValue[],
): number {
  const diff = argsComplexity(a) - argsComplexity(b);
  if (diff !== 0) return diff;
  const keyA = canonicalArgsKey(a);
  const keyB = canonicalArgsKey(b);
  return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
}

function shrinkIntValue(
  current: number,
  min?: number,
  max?: number,
): readonly number[] {
  if (!Number.isSafeInteger(current)) return [];
  const target =
    min !== undefined && min > 0
      ? min
      : max !== undefined && max < 0
        ? max
        : 0;

  const candidates: number[] = [];
  const seen = new Set<number>([normalizeZero(current)]);
  const currentScore = valueComplexity({ kind: "int", value: current });

  const tryPush = (n: number): void => {
    if (!Number.isSafeInteger(n)) return;
    const norm = normalizeZero(n);
    if (min !== undefined && norm < min) return;
    if (max !== undefined && norm > max) return;
    if (seen.has(norm)) return;
    if (valueComplexity({ kind: "int", value: norm }) >= currentScore) return;
    seen.add(norm);
    candidates.push(norm);
  };

  // Try target directly (e.g. 0 or min)
  tryPush(target);

  // If negative, try positive mirror first
  if (current < 0) {
    tryPush(-current);
  }

  // Binary halving steps from `current` toward `target` for O(log N) convergence
  // (e.g., for current=80, target=0: tries 40, 60, 70, 75, 78, 79).
  let step = Math.trunc((current - target) / 2);
  while (step !== 0) {
    tryPush(current - step);
    const nextStep = Math.trunc(step / 2);
    if (nextStep === step) break;
    step = nextStep;
  }

  // Immediate neighbor toward target
  if (current > target) {
    tryPush(current - 1);
  } else if (current < target) {
    tryPush(current + 1);
  }

  return candidates;
}

function generateValueShrinks(
  value: SemanticTypedValue,
  domain: SemanticValueDomain,
  depth = 0,
): readonly SemanticTypedValue[] {
  if (depth > SEMANTIC_MAX_VALUE_DEPTH) {
    throw new SemanticCompareError({
      code: "semantic/limit-exceeded",
      message: `Value domain nesting depth exceeds maximum (${SEMANTIC_MAX_VALUE_DEPTH})`,
    });
  }
  switch (domain.kind) {
    case "const":
      return [];

    case "int": {
      if (value.kind !== "int") return [];
      return shrinkIntValue(value.value, domain.min, domain.max).map((n) => ({
        kind: "int" as const,
        value: n,
      }));
    }

    case "finite": {
      const currentScore = valueComplexity(value);
      const out: SemanticTypedValue[] = [];
      for (const candidate of domain.values) {
        if (valueComplexity(candidate) < currentScore) {
          out.push(candidate);
        }
      }
      return out;
    }

    case "option": {
      if (value.kind === "none") return [];
      if (value.kind !== "some") return [];
      const out: SemanticTypedValue[] = [];
      if (domain.includeNone !== false) {
        out.push({ kind: "none" });
      }
      for (const innerShrink of generateValueShrinks(value.value, domain.inner, depth + 1)) {
        out.push({ kind: "some", value: innerShrink });
      }
      return out;
    }

    case "variant": {
      if (value.kind !== "variant" || value.payload === undefined || domain.payload === undefined) {
        return [];
      }
      return generateValueShrinks(value.payload, domain.payload, depth + 1).map((payload) => ({
        kind: "variant" as const,
        tag: value.tag,
        payload,
      }));
    }

    case "record": {
      if (value.kind !== "record") return [];
      const domainByKey = new Map(domain.fields.map((f) => [f.key, f.domain]));
      const out: SemanticTypedValue[] = [];
      for (let i = 0; i < value.entries.length; i++) {
        const entry = value.entries[i]!;
        const fieldDomain = domainByKey.get(entry.key);
        if (!fieldDomain) continue;
        for (const fieldShrink of generateValueShrinks(entry.value, fieldDomain, depth + 1)) {
          const nextEntries = value.entries.map((e, idx) =>
            idx === i ? { key: e.key, value: fieldShrink } : e,
          );
          out.push({ kind: "record", entries: nextEntries });
        }
      }
      return out;
    }

    case "list":
    case "vector": {
      if (value.kind !== domain.kind) return [];
      const out: SemanticTypedValue[] = [];
      for (let i = 0; i < value.items.length; i++) {
        const elemDomain = domain.elements[i];
        if (!elemDomain) continue;
        for (const elemShrink of generateValueShrinks(value.items[i]!, elemDomain, depth + 1)) {
          const nextItems = value.items.map((item, idx) =>
            idx === i ? elemShrink : item,
          );
          out.push({ kind: value.kind, items: nextItems });
        }
      }
      return out;
    }
  }
}

function generateArgTupleShrinks(
  args: readonly SemanticTypedValue[],
  argDomains: readonly SemanticValueDomain[],
): readonly (readonly SemanticTypedValue[])[] {
  const candidates: (readonly SemanticTypedValue[])[] = [];
  for (let i = 0; i < args.length; i++) {
    const domain = argDomains[i];
    if (!domain) continue;
    for (const shrunkArg of generateValueShrinks(args[i]!, domain)) {
      candidates.push(args.map((a, idx) => (idx === i ? shrunkArg : a)));
    }
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// Disclaimer builder (never claims global minimality or equivalence)
// ---------------------------------------------------------------------------

function buildDisclaimer(params: {
  readonly report: SemanticCompareReport;
  readonly smallestObservedWitness: ObservedWitness | null;
  readonly totalCandidateSpace: number;
  readonly budgetExhausted: boolean;
  readonly effectiveMaxCases: number;
  readonly nonIntegerComparisons: number;
}): string {
  const {
    report,
    smallestObservedWitness,
    totalCandidateSpace,
    budgetExhausted,
    effectiveMaxCases,
    nonIntegerComparisons,
  } = params;

  if (report.status === "inconclusive") {
    const witnessNote =
      smallestObservedWitness !== null
        ? ` Smallest observed witness "${smallestObservedWitness.caseId}" is NOT proven globally minimal.`
        : "";
    return (
      `Inconclusive bounded search: ${report.unavailable} of ${report.total} generated case(s) ` +
      `were unavailable (e.g., unsupported computation, limit overrun, or runtime failure).` +
      `${witnessNote} This result does NOT establish global equivalence or completeness.`
    );
  }

  if (smallestObservedWitness !== null) {
    const budgetNote = budgetExhausted
      ? `; search budget (${effectiveMaxCases}) was exhausted out of ${totalCandidateSpace} candidate(s)`
      : "";
    const shrinkNote = smallestObservedWitness.shrunk
      ? `; replay-verified shrink completed in ${smallestObservedWitness.shrinkSteps} step(s)`
      : "";
    return (
      `Smallest observed witness "${smallestObservedWitness.caseId}" found under bounded generated search ` +
      `(${report.total} case(s) evaluated${budgetNote}${shrinkNote}). ` +
      `This is the smallest witness observed within the bounded search — NOT a claim of global minimality.`
    );
  }

  const budgetNote = budgetExhausted
    ? ` (search budget of ${effectiveMaxCases} exhausted out of ${totalCandidateSpace} candidate(s))`
    : "";
  const nonIntNote =
    nonIntegerComparisons > 0
      ? ` (${nonIntegerComparisons} comparison(s) had no extractable safe-integer literal)`
      : "";
  return (
    `No distinguishing witness observed across ${report.total} bounded generated case(s)${budgetNote}${nonIntNote}. ` +
    `Agreement on this bounded search is NOT a proof of global equivalence.`
  );
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Search for a distinguishing witness between `left` and `right` revisions
 * over AST-extracted integer comparison boundaries and explicit typed finite
 * domains under a deterministic budget.
 *
 * When a witness is found and `shrink !== false`, attempts to shrink the
 * witness strictly within `argDomains`, accepting a shrunk input ONLY when
 * replaying both revisions through `runner` confirms the behavioral difference
 * persists.
 */
export async function distinguishRevisions(
  request: SemanticDistinguishRequest,
  runner: SemanticRunner,
): Promise<SemanticDistinguishReport> {
  const limitsRes = validateSemanticLimits(request.limits, "limits");
  if (!limitsRes.ok) {
    const primary = limitsRes.issues[0];
    throw new SemanticCompareError({
      code: primary?.code ?? "semantic/invalid-limits",
      message: primary?.message ?? "Invalid semantic limits",
      issues: limitsRes.issues,
    });
  }
  const limits = limitsRes.value;

  let effectiveMaxCases = limits.maxCases;
  if (request.maxGeneratedCases !== undefined) {
    if (!Number.isSafeInteger(request.maxGeneratedCases) || request.maxGeneratedCases < 1) {
      throw new SemanticCompareError({
        code: "semantic/invalid-limits",
        message: "maxGeneratedCases must be a positive safe integer",
        issues: [
          {
            code: "semantic/invalid-limits",
            path: "maxGeneratedCases",
            message: "Expected positive safe integer for maxGeneratedCases",
          },
        ],
      });
    }
    if (request.maxGeneratedCases > SEMANTIC_MAX_LIMITS.maxCases) {
      throw new SemanticCompareError({
        code: "semantic/limit-exceeded",
        message: `maxGeneratedCases (${request.maxGeneratedCases}) exceeds maximum (${SEMANTIC_MAX_LIMITS.maxCases})`,
        issues: [
          {
            code: "semantic/limit-exceeded",
            path: "maxGeneratedCases",
            message: `maxGeneratedCases (${request.maxGeneratedCases}) exceeds maximum (${SEMANTIC_MAX_LIMITS.maxCases})`,
          },
        ],
      });
    }
    effectiveMaxCases = Math.min(request.maxGeneratedCases, limits.maxCases);
  }

  const maxShrinkSteps = request.maxShrinkSteps ?? DEFAULT_MAX_SHRINK_STEPS;
  if (!Number.isSafeInteger(maxShrinkSteps) || maxShrinkSteps < 0) {
    throw new SemanticCompareError({
      code: "semantic/invalid-limits",
      message: "maxShrinkSteps must be a non-negative safe integer",
      issues: [
        {
          code: "semantic/invalid-limits",
          path: "maxShrinkSteps",
          message: "Expected non-negative safe integer for maxShrinkSteps",
        },
      ],
    });
  }
  if (maxShrinkSteps > MAX_SHRINK_STEPS) {
    throw new SemanticCompareError({
      code: "semantic/limit-exceeded",
      message: `maxShrinkSteps (${maxShrinkSteps}) exceeds maximum (${MAX_SHRINK_STEPS})`,
      issues: [
        {
          code: "semantic/limit-exceeded",
          path: "maxShrinkSteps",
          message: `maxShrinkSteps (${maxShrinkSteps}) exceeds maximum (${MAX_SHRINK_STEPS})`,
        },
      ],
    });
  }

  const shouldShrink = request.shrink !== false && maxShrinkSteps > 0;

  const generated = generateBoundaryCases({
    leftGraph: request.leftGraph,
    rightGraph: request.rightGraph,
    argDomains: request.argDomains,
    maxCases: effectiveMaxCases,
    ...(request.suppliedCases !== undefined ? { suppliedCases: request.suppliedCases } : {}),
    ...(request.formatCaseId !== undefined ? { formatCaseId: request.formatCaseId } : {}),
  });

  if (!generated.ok) {
    const primary = generated.issues[0];
    throw new SemanticCompareError({
      code: primary?.code ?? "semantic/invalid-request",
      message: primary?.message ?? "Failed to generate bounded comparison cases",
      issues: generated.issues,
    });
  }

  const {
    cases,
    extractedBoundaries,
    nonIntegerComparisons,
    parseErrors,
    totalCandidateSpace,
    budgetExhausted,
  } = generated.value;

  const report = await compareRevisions(
    {
      left: request.left,
      right: request.right,
      observation: request.observation,
      cases,
      limits,
      scope: "generated",
      generationOptions: {
        strategy: SEMANTIC_DISTINGUISH_STRATEGY,
        maxGeneratedCases: effectiveMaxCases,
        shrink: shouldShrink,
      },
    },
    runner,
  );

  const caseById = new Map<string, SemanticCase>(cases.map((c) => [c.id, c]));

  // Select the smallest initially observed witness from `report.witnesses`.
  let bestWitness: ObservedWitness | null = null;
  for (const row of report.witnesses) {
    const c = caseById.get(row.caseId);
    if (!c) continue;
    if (
      bestWitness === null ||
      compareArgsOrder(c.args, bestWitness.args) < 0
    ) {
      bestWitness = {
        caseId: row.caseId,
        originalCaseId: row.caseId,
        args: c.args,
        left: row.left,
        right: row.right,
        shrunk: false,
        shrinkSteps: 0,
      };
    }
  }

  // Replay-verified shrinking: only accept a smaller input when replaying
  // both revisions through `runner` confirms the behavioral difference persists.
  if (bestWitness !== null && shouldShrink) {
    let current = bestWitness;
    const triedKeys = new Set<string>([canonicalArgsKey(current.args)]);
    let replayAttempts = 0;

    while (replayAttempts < maxShrinkSteps) {
      const candidates = generateArgTupleShrinks(current.args, request.argDomains);
      let improved = false;

      for (const candArgs of candidates) {
        if (replayAttempts >= maxShrinkSteps) break;

        // Strictly validate candidate args before replaying.
        const validatedArgs: SemanticTypedValue[] = [];
        let valid = true;
        for (const arg of candArgs) {
          const check = validateTypedValue(arg);
          if (!check.ok) {
            valid = false;
            break;
          }
          validatedArgs.push(check.value);
        }
        if (!valid) continue;

        const key = canonicalArgsKey(validatedArgs);
        if (triedKeys.has(key)) continue;
        triedKeys.add(key);

        replayAttempts += 1;
        const probeId = request.formatCaseId
          ? request.formatCaseId(validatedArgs, replayAttempts)
          : `shrink:${replayAttempts}`;
        const probeCase: SemanticCase = { id: probeId, args: validatedArgs };

        const [leftEval, rightEval] = await Promise.all([
          runner.evaluateCases({
            revision: request.left,
            observation: request.observation,
            cases: [probeCase],
            limits,
          }),
          runner.evaluateCases({
            revision: request.right,
            observation: request.observation,
            cases: [probeCase],
            limits,
          }),
        ]);

        const leftOutcome = leftEval.results.find((r) => r.caseId === probeId)?.outcome;
        const rightOutcome = rightEval.results.find((r) => r.caseId === probeId)?.outcome;

        if (
          leftOutcome !== undefined &&
          rightOutcome !== undefined &&
          leftOutcome.kind !== "unavailable" &&
          rightOutcome.kind !== "unavailable" &&
          !semanticOutcomesEqual(leftOutcome, rightOutcome)
        ) {
          current = {
            caseId: probeId,
            originalCaseId: current.originalCaseId,
            args: validatedArgs,
            left: leftOutcome,
            right: rightOutcome,
            shrunk: true,
            shrinkSteps: current.shrinkSteps + 1,
          };
          improved = true;
          break;
        }
      }

      if (!improved) break;
    }

    bestWitness = current;
  }

  const disclaimer = buildDisclaimer({
    report,
    smallestObservedWitness: bestWitness,
    totalCandidateSpace,
    budgetExhausted,
    effectiveMaxCases,
    nonIntegerComparisons,
  });

  return {
    version: SEMANTIC_REPORT_VERSION,
    scope: "generated",
    status: report.status,
    report,
    smallestObservedWitness: bestWitness,
    extractedBoundaries,
    generatedCases: cases,
    totalCandidateSpace,
    budgetExhausted,
    nonIntegerComparisons,
    parseErrors,
    disclaimer,
  };
}
