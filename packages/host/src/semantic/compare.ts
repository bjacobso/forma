/**
 * Behavioral comparison engine over the frozen G0 `SemanticRunner` boundary
 * (RFC 0031, Wave 1B).
 *
 * Browser-safe: contains ZERO `node:*` imports and zero direct imports of
 * `runner.ts`.
 */
import type { Diagnostic } from "@forma-language/core/diagnostic";
import {
  SEMANTIC_REPORT_VERSION,
  computeComparisonDigest,
  validateCompareRequest,
  type SemanticCompareReport,
  type SemanticCompareRequest,
  type SemanticComparisonScope,
  type SemanticComparisonStatus,
  type SemanticErrorCode,
  type SemanticOutcome,
  type SemanticRow,
  type SemanticRunner,
  type SemanticRunnerCaseResult,
  type SemanticValidationIssue,
} from "./contract.js";
import { semanticOutcomesEqual } from "./equality.js";

/**
 * Structured error thrown when a semantic comparison request is rejected
 * before case execution (malformed request, duplicate case IDs, empty corpus,
 * limit violation, invalid revision pair, unknown export, incompatible types,
 * or unsupported effects).
 */
export class SemanticCompareError extends Error {
  readonly code: SemanticErrorCode;
  readonly issues: readonly SemanticValidationIssue[];
  readonly diagnostics: readonly Diagnostic[];

  constructor(options: {
    readonly code: SemanticErrorCode;
    readonly message: string;
    readonly issues?: readonly SemanticValidationIssue[] | undefined;
    readonly diagnostics?: readonly Diagnostic[] | undefined;
  }) {
    super(options.message);
    this.name = "SemanticCompareError";
    this.code = options.code;
    this.issues = options.issues ?? [];
    this.diagnostics = options.diagnostics ?? [];
  }
}

function indexRunnerResults(
  side: "left" | "right",
  results: readonly SemanticRunnerCaseResult[],
): Map<string, SemanticOutcome> {
  const byCaseId = new Map<string, SemanticOutcome>();
  for (const entry of results) {
    if (byCaseId.has(entry.caseId)) {
      byCaseId.set(entry.caseId, {
        kind: "unavailable",
        reason: `Runner returned duplicate result for case "${entry.caseId}" on ${side} revision`,
        code: "semantic/internal-error",
        diagnostics: [],
      });
    } else {
      byCaseId.set(entry.caseId, entry.outcome);
    }
  }
  return byCaseId;
}

function unrunOutcome(side: "left" | "right", caseId: string): SemanticOutcome {
  return {
    kind: "unavailable",
    reason: `Case "${caseId}" was not evaluated on ${side} revision`,
    code: "semantic/limit-exceeded",
    diagnostics: [],
  };
}

function buildCoverageNote(params: {
  readonly status: SemanticComparisonStatus;
  readonly scope: SemanticComparisonScope;
  readonly total: number;
  readonly equal: number;
  readonly changed: number;
  readonly unavailable: number;
  readonly witnessCount: number;
  readonly truncated: boolean;
}): string {
  const { status, scope, total, equal, changed, unavailable, witnessCount, truncated } = params;
  if (status === "inconclusive") {
    return (
      `Inconclusive: ${unavailable} of ${total} ${scope} case(s) unavailable ` +
      `(${equal} equal, ${changed} changed); does not establish equivalence.`
    );
  }
  if (changed === 0) {
    return (
      `Agreement observed only on the ${total} ${scope} case(s); ` +
      `this is not a proof of global equivalence.`
    );
  }
  const truncationSuffix = truncated
    ? `; witness preview truncated to ${witnessCount} of ${changed}`
    : "";
  return (
    `Observed ${changed} behavioral difference(s) across ${total} ${scope} case(s) ` +
    `(${equal} equal)${truncationSuffix}.`
  );
}

/**
 * Compare two pinned revisions over a typed case corpus using an injected
 * `SemanticRunner`.
 *
 * 1. Validates the request envelope, limits, case IDs, and typed values via
 *    `validateCompareRequest` before invoking the runner.
 * 2. Validates both revisions together via `runner.validatePair` before
 *    evaluating any cases.
 * 3. Accounts for every case exactly once (`equal + changed + unavailable === total`):
 *    - `unavailable` on either side wins (even if both sides fail identically).
 *    - Unrun remainder cases count as `unavailable`.
 *    - Any `unavailable` case yields `status: "inconclusive"`; otherwise `"complete"`.
 * 4. Preserves deterministic witness ordering (input case order) capped at
 *    `effectiveLimits.maxWitnesses`, setting `truncated: true` when trimmed
 *    without ever lowering `changed`.
 */
export async function compareRevisions(
  request: SemanticCompareRequest,
  runner: SemanticRunner,
): Promise<SemanticCompareReport> {
  const validated = validateCompareRequest(request);
  if (!validated.ok) {
    const primary = validated.issues[0];
    throw new SemanticCompareError({
      code: primary?.code ?? "semantic/invalid-request",
      message: primary?.message ?? "Invalid semantic comparison request",
      issues: validated.issues,
    });
  }

  const { left, right, observation, cases, limits, scope, generationOptions } = validated.value;

  const pairValidation = await runner.validatePair({
    left,
    right,
    observation,
    cases,
    limits,
  });
  if (!pairValidation.ok) {
    throw new SemanticCompareError({
      code: pairValidation.code ?? "semantic/invalid-request",
      message: pairValidation.message ?? "Revision pair validation failed",
      diagnostics: pairValidation.diagnostics,
    });
  }

  const leftEval = await runner.evaluateCases({
    revision: left,
    observation,
    cases,
    limits,
  });
  const rightEval = await runner.evaluateCases({
    revision: right,
    observation,
    cases,
    limits,
  });

  const leftByCaseId = indexRunnerResults("left", leftEval.results);
  const rightByCaseId = indexRunnerResults("right", rightEval.results);

  let equal = 0;
  let changed = 0;
  let unavailable = 0;
  const witnesses: SemanticRow[] = [];

  for (const testCase of cases) {
    const leftOutcome = leftByCaseId.get(testCase.id) ?? unrunOutcome("left", testCase.id);
    const rightOutcome = rightByCaseId.get(testCase.id) ?? unrunOutcome("right", testCase.id);

    if (leftOutcome.kind === "unavailable" || rightOutcome.kind === "unavailable") {
      unavailable += 1;
      continue;
    }

    if (semanticOutcomesEqual(leftOutcome, rightOutcome)) {
      equal += 1;
      continue;
    }

    changed += 1;
    if (witnesses.length < limits.maxWitnesses) {
      witnesses.push({
        caseId: testCase.id,
        left: leftOutcome,
        right: rightOutcome,
      });
    }
  }

  const total = cases.length;
  const status: SemanticComparisonStatus = unavailable > 0 ? "inconclusive" : "complete";
  const truncated = changed > witnesses.length;
  const runnerVersion =
    leftEval.runnerVersion || rightEval.runnerVersion || runner.runnerVersion;

  const comparisonDigest = computeComparisonDigest({
    left,
    right,
    observation,
    cases,
    scope,
    runnerVersion,
    effectiveLimits: limits,
    ...(generationOptions !== undefined ? { generationOptions } : {}),
  });

  const coverageNote = buildCoverageNote({
    status,
    scope,
    total,
    equal,
    changed,
    unavailable,
    witnessCount: witnesses.length,
    truncated,
  });

  return {
    version: SEMANTIC_REPORT_VERSION,
    comparisonDigest,
    left,
    right,
    observation,
    scope,
    status,
    total,
    equal,
    changed,
    unavailable,
    witnesses,
    truncated,
    effectiveLimits: limits,
    runnerVersion,
    coverageNote,
    ...(generationOptions !== undefined ? { generationOptions } : {}),
  };
}
