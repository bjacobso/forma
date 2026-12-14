/**
 * Card 3B · Evidence-driven ledger repair search for M1.
 *
 * Enumerates syntax-preserving candidate expressions for `credit-delta`'s
 * success branch using a small neighbor grammar (`(- n 1)`, `n`, `(+ n 1)`),
 * ranks candidates solely from symbolic law verification (L1-L5), replayed
 * counterexamples, and cross-path evaluator/Effect consistency, and produces
 * an in-memory proposed patch bound to exact source and law digests.
 *
 * Isolation invariant:
 * Never reads the canonical original source file, never imports any external
 * reference implementation, never accesses withheld evaluation cases, and
 * never computes a diff against a reference solution while ranking.
 */

import { createHash } from "node:crypto";
import { loadLawsSource, verifyTransitionLaws } from "../proof/index.mjs";
import { evaluateTransfer, evaluateTransferBatch } from "../evaluator/index.mjs";
import { compileAndLoadTransfer } from "../effect/index.mjs";
import { checkEvidenceConsistency, compareInterpreters } from "../compare/index.mjs";
import { PROOF_GRADES } from "../fixtures/report/schema.mjs";

async function loadPackage(specifier, workspaceFallback) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(new URL(workspaceFallback, import.meta.url));
  }
}

const { parse, typecheck } = await loadPackage(
  "@forma-language/forma",
  "../../../packages/forma/dist/index.mjs",
);

export const REPAIR_GRAMMAR = Object.freeze({
  name: "m1-credit-delta-neighbors/v1",
  targetForm: "credit-delta",
  candidates: Object.freeze(["(- n 1)", "n", "(+ n 1)"]),
});

/**
 * Small deterministic domain probes covering all four pure transition branches
 * for cross-path evaluator/Effect consistency checks (derived solely from the
 * admitted single-step domain contract).
 */
const CROSS_PATH_PROBES = Object.freeze([
  Object.freeze({ debitBefore: 1, creditBefore: 0, amount: 1, sameAccount: false }),
  Object.freeze({ debitBefore: 5, creditBefore: 2, amount: 3, sameAccount: false }),
  Object.freeze({ debitBefore: 2, creditBefore: 1, amount: 1, sameAccount: true }),
  Object.freeze({ debitBefore: 2, creditBefore: 1, amount: 0, sameAccount: false }),
  Object.freeze({ debitBefore: 1, creditBefore: 1, amount: 2, sameAccount: false }),
]);

export class RepairError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "RepairError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

function sha256Digest(text) {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function isSymbol(node, name) {
  return node?.kind === "symbol" && node.value === name;
}

function isListWithHead(node, headName, arity = undefined) {
  return (
    node?.kind === "list" &&
    Array.isArray(node.items) &&
    node.items.length > 0 &&
    isSymbol(node.items[0], headName) &&
    (arity === undefined || node.items.length === arity)
  );
}

function collectNodes(node, visitor) {
  if (!node || typeof node !== "object") return;
  visitor(node);
  if (Array.isArray(node.items)) {
    for (const child of node.items) {
      collectNodes(child, visitor);
    }
  }
  if (Array.isArray(node.entries)) {
    for (const entry of node.entries) {
      if (entry?.key) collectNodes(entry.key, visitor);
      if (entry?.value) collectNodes(entry.value, visitor);
    }
  }
}

function freezeSpan(span) {
  return Object.freeze({
    sourceId: span.sourceId,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
    startLine: span.startLine,
    startColumn: span.startColumn,
  });
}

/**
 * Locate the unique success-branch expression AST node inside
 * `(define credit-delta ...)` of `brokenSource`.
 */
function locateCreditDeltaSuccessBranch(brokenSource, sourceId = "m1-broken.lisp") {
  if (typeof brokenSource !== "string" || brokenSource.length === 0) {
    throw new RepairError("INVALID_SOURCE", "m1Source must be a non-empty string.");
  }

  const parsed = parse({ source: brokenSource, sourceId });
  if (parsed.diagnostics.length > 0 || !Array.isArray(parsed.ast)) {
    const messages = parsed.diagnostics.map((d) => d.message).join("; ");
    throw new RepairError(
      "PARSE_FAILED",
      `Failed to parse broken source "${sourceId}": ${messages || "no AST produced"}`,
      { diagnostics: parsed.diagnostics },
    );
  }

  const defineForms = parsed.ast.filter(
    (form) =>
      isListWithHead(form, "define") &&
      form.items.length >= 4 &&
      isSymbol(form.items[1], REPAIR_GRAMMAR.targetForm),
  );

  if (defineForms.length === 0) {
    throw new RepairError(
      "MISSING_TARGET_NODE",
      `Target form (define ${REPAIR_GRAMMAR.targetForm} ...) not found in ${sourceId}.`,
    );
  }
  if (defineForms.length > 1) {
    throw new RepairError(
      "AMBIGUOUS_TARGET_NODE",
      `Ambiguous target form: found ${defineForms.length} definitions of ${REPAIR_GRAMMAR.targetForm}.`,
      { matchCount: defineForms.length },
    );
  }

  const bodyNode = defineForms[0].items[3];
  const ifNodes = [];
  collectNodes(bodyNode, (node) => {
    if (isListWithHead(node, "if", 4)) {
      ifNodes.push(node);
    }
  });

  if (ifNodes.length === 0) {
    throw new RepairError(
      "MISSING_TARGET_NODE",
      `No (if ...) expression found inside (define ${REPAIR_GRAMMAR.targetForm} ...).`,
    );
  }
  if (ifNodes.length > 1) {
    throw new RepairError(
      "AMBIGUOUS_TARGET_NODE",
      `Ambiguous (if ...) expression inside (define ${REPAIR_GRAMMAR.targetForm} ...): found ${ifNodes.length} matches.`,
      { matchCount: ifNodes.length },
    );
  }

  const targetNode = ifNodes[0].items[2];
  const span = targetNode?.span;
  if (
    !span ||
    !Number.isInteger(span.startOffset) ||
    !Number.isInteger(span.endOffset) ||
    span.startOffset < 0 ||
    span.endOffset <= span.startOffset ||
    span.endOffset > brokenSource.length
  ) {
    throw new RepairError(
      "INVALID_AST_SPAN",
      `Invalid AST span on ${REPAIR_GRAMMAR.targetForm} success branch: ${JSON.stringify(span)}`,
    );
  }

  return {
    span: freezeSpan(span),
    beforeText: brokenSource.slice(span.startOffset, span.endOffset),
  };
}

/**
 * Splice a validated candidate expression into the located AST span and verify
 * that the resulting Forma module parses and typechecks cleanly.
 */
function buildCandidateSource(brokenSource, target, expression, candidateIndex) {
  if (typeof expression !== "string" || expression.trim().length === 0) {
    throw new RepairError(
      "INVALID_CANDIDATE_SYNTAX",
      `Candidate at index ${candidateIndex} must be a non-empty expression string.`,
    );
  }

  const exprParsed = parse({
    source: expression,
    sourceId: `candidate-${candidateIndex}-expr.lisp`,
  });
  if (exprParsed.diagnostics.length > 0 || !exprParsed.ast || exprParsed.ast.length !== 1) {
    throw new RepairError(
      "INVALID_CANDIDATE_SYNTAX",
      `Candidate expression "${expression}" is not a single valid Forma expression.`,
      { diagnostics: exprParsed.diagnostics },
    );
  }

  const source =
    brokenSource.slice(0, target.span.startOffset) +
    expression +
    brokenSource.slice(target.span.endOffset);

  const candidateSourceId = `repair-candidate-${candidateIndex}.lisp`;
  const reparsed = parse({ source, sourceId: candidateSourceId });
  if (reparsed.diagnostics.length > 0) {
    throw new RepairError(
      "INVALID_CANDIDATE_SYNTAX",
      `Candidate "${expression}" produced unparseable source: ${reparsed.diagnostics.map((d) => d.message).join("; ")}`,
      { diagnostics: reparsed.diagnostics },
    );
  }

  const checked = typecheck({ source, sourceId: candidateSourceId });
  if (checked.diagnostics.length > 0) {
    throw new RepairError(
      "CANDIDATE_TYPECHECK_FAILED",
      `Candidate "${expression}" failed typecheck: ${checked.diagnostics.map((d) => d.message).join("; ")}`,
      { diagnostics: checked.diagnostics },
    );
  }

  return {
    source,
    sha256: sha256Digest(source),
  };
}

function modelToTransferInput(model) {
  if (
    !model ||
    typeof model !== "object" ||
    typeof model.a !== "number" ||
    typeof model.b !== "number" ||
    typeof model.n !== "number" ||
    typeof model.s !== "boolean"
  ) {
    return null;
  }
  return Object.freeze({
    debitBefore: model.a,
    creditBefore: model.b,
    amount: model.n,
    sameAccount: model.s,
  });
}

function deduplicateInputs(inputs) {
  const seen = new Set();
  const result = [];
  for (const input of inputs) {
    const key = `${input.debitBefore},${input.creditBefore},${input.amount},${input.sameAccount}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(input);
    }
  }
  return result;
}

/**
 * Search the bounded neighbor grammar for an M1 `credit-delta` repair.
 *
 * Accepts either:
 *   `searchM1Repair(m1Source, options?)`
 * or:
 *   `searchM1Repair(m1Source, lawsSource, options?)`
 */
export async function searchM1Repair(m1Source, lawsSourceOrOptions = undefined, maybeOptions = undefined) {
  let explicitLawsSource;
  let options;
  if (typeof lawsSourceOrOptions === "string") {
    explicitLawsSource = lawsSourceOrOptions;
    options = maybeOptions ?? {};
  } else {
    options = lawsSourceOrOptions ?? {};
    explicitLawsSource = options.lawsSource;
  }

  const {
    candidates: rawCandidates = REPAIR_GRAMMAR.candidates,
    includeLean = true,
    includeZ3 = true,
    z3Path = "z3",
    leanPath = "lean",
    customBackends,
    maxCandidates,
    runEffectCheck = true,
    timeoutMs = 15_000,
  } = options;

  if (!Array.isArray(rawCandidates) || rawCandidates.length === 0) {
    throw new RepairError("INVALID_CANDIDATES", "candidates must be a non-empty array of expression strings.");
  }

  const effectiveMaxCandidates =
    maxCandidates === undefined ? rawCandidates.length : maxCandidates;
  if (!Number.isInteger(effectiveMaxCandidates) || effectiveMaxCandidates < 1) {
    throw new RepairError("INVALID_CANDIDATES", "maxCandidates must be a positive integer.");
  }

  const candidateExpressions = rawCandidates.slice(0, effectiveMaxCandidates);
  const brokenSourceSha256 = sha256Digest(m1Source);
  const resolvedLawsSource =
    explicitLawsSource !== undefined ? explicitLawsSource : loadLawsSource().source;
  const lawsSha256 = sha256Digest(resolvedLawsSource);

  const target = locateCreditDeltaSuccessBranch(m1Source);
  const expectedBackendCount = Array.isArray(customBackends)
    ? customBackends.length
    : (includeZ3 ? 1 : 0) + (includeLean ? 1 : 0);

  const evaluatedCandidates = [];

  for (let idx = 0; idx < candidateExpressions.length; idx++) {
    const expression = candidateExpressions[idx];
    const built = buildCandidateSource(m1Source, target, expression, idx);

    const verification = await verifyTransitionLaws(built.source, {
      lawsSource: resolvedLawsSource,
      includeZ3,
      includeLean,
      z3Path,
      leanPath,
      customBackends,
      timeoutMs,
    });

    const evidence = verification.evidence ?? [];
    const obligations = verification.obligations ?? [];
    const consistency =
      evidence.length > 0
        ? checkEvidenceConsistency(evidence)
        : Object.freeze({ ok: false, status: "empty", contradictions: Object.freeze([]) });

    const evidenceByLaw = new Map();
    for (const row of evidence) {
      if (!evidenceByLaw.has(row.lawId)) {
        evidenceByLaw.set(row.lawId, []);
      }
      evidenceByLaw.get(row.lawId).push(row);
    }

    const supportedLaws = [];
    const refutedLaws = [];
    const inconclusiveLaws = [];

    for (const ob of obligations) {
      const rows = evidenceByLaw.get(ob.id) ?? [];
      const hasRefutation = rows.some((r) => r.grade === "replayed-counterexample");
      const proofCount = rows.filter((r) => PROOF_GRADES.includes(r.grade)).length;

      if (hasRefutation && proofCount > 0) {
        // Contradiction fails closed.
        inconclusiveLaws.push(ob.id);
      } else if (hasRefutation) {
        refutedLaws.push(ob.id);
      } else if (
        expectedBackendCount > 0 &&
        rows.length >= expectedBackendCount &&
        proofCount === rows.length
      ) {
        supportedLaws.push(ob.id);
      } else {
        inconclusiveLaws.push(ob.id);
      }
    }

    // Replay concrete counterexamples through the Forma evaluator.
    const replayedCounterexamples = [];
    const counterexampleInputs = [];
    for (const row of evidence) {
      if (row.grade === "replayed-counterexample" && row.model) {
        const input = modelToTransferInput(row.model);
        if (input) {
          counterexampleInputs.push(input);
          const evaluatorObservation = await evaluateTransfer(built.source, input);
          replayedCounterexamples.push(
            Object.freeze({
              lawId: row.lawId,
              lawGroup: row.lawGroup,
              backend: row.backend,
              model: Object.freeze({ ...row.model }),
              input,
              evaluatorObservation,
            }),
          );
        }
      }
    }

    // Cross-path evaluator vs generated Effect TypeScript consistency check.
    let crossPathCheck = Object.freeze({
      checked: false,
      ok: null,
      total: 0,
      crossPathDiffs: 0,
    });

    if (runEffectCheck) {
      const probeInputs = deduplicateInputs([...CROSS_PATH_PROBES, ...counterexampleInputs]);
      const evalBatch = await evaluateTransferBatch(built.source, probeInputs);
      const effectRunner = await compileAndLoadTransfer(built.source);
      try {
        const effectBatch = await effectRunner.runBatch(probeInputs);
        const cmp = compareInterpreters(evalBatch.observations, effectBatch.observations);
        crossPathCheck = Object.freeze({
          checked: true,
          ok: cmp.ok,
          total: cmp.total,
          crossPathDiffs: cmp.crossPathDiffs,
        });
      } finally {
        effectRunner.dispose();
      }
    }

    const hasContradictions =
      (verification.summary?.contradictions?.length ?? 0) > 0 ||
      (consistency.contradictions?.length ?? 0) > 0;

    let grade;
    if (hasContradictions) {
      grade = "unresolved";
    } else if (refutedLaws.length > 0) {
      grade = "refuted";
    } else if (
      verification.ok &&
      consistency.ok &&
      obligations.length > 0 &&
      supportedLaws.length === obligations.length &&
      refutedLaws.length === 0 &&
      inconclusiveLaws.length === 0 &&
      (!runEffectCheck || crossPathCheck.ok === true)
    ) {
      grade = "supported";
    } else {
      grade = "unresolved";
    }

    evaluatedCandidates.push(
      Object.freeze({
        index: idx,
        expression,
        source: built.source,
        sha256: built.sha256,
        evidence: Object.freeze(evidence),
        supportedLaws: Object.freeze(supportedLaws),
        refutedLaws: Object.freeze(refutedLaws),
        inconclusiveLaws: Object.freeze(inconclusiveLaws),
        replayedCounterexamples: Object.freeze(replayedCounterexamples),
        crossPathCheck,
        solverVersions: Object.freeze({ ...(verification.solverVersions ?? {}) }),
        grade,
      }),
    );
  }

  // Deterministic tie-break: first candidate in grammar order with grade === "supported".
  const winner = evaluatedCandidates.find((c) => c.grade === "supported") ?? null;

  let status;
  let patch = null;

  if (winner) {
    status = "repaired";
    patch = Object.freeze({
      brokenSourceSha256,
      lawsSha256,
      grammar: Object.freeze({
        name: REPAIR_GRAMMAR.name,
        targetForm: REPAIR_GRAMMAR.targetForm,
        candidates: Object.freeze([...candidateExpressions]),
      }),
      limits: Object.freeze({
        maxCandidates: effectiveMaxCandidates,
        timeoutMs,
        includeZ3,
        includeLean,
        runEffectCheck,
      }),
      targetForm: REPAIR_GRAMMAR.targetForm,
      span: target.span,
      beforeText: target.beforeText,
      afterText: winner.expression,
      repairedSourceSha256: winner.sha256,
    });
  } else if (evaluatedCandidates.every((c) => c.grade === "refuted")) {
    status = "exhausted";
  } else {
    status = "unresolved";
  }

  return Object.freeze({
    status,
    brokenSourceSha256,
    lawsSha256,
    grammar: Object.freeze({
      name: REPAIR_GRAMMAR.name,
      targetForm: REPAIR_GRAMMAR.targetForm,
      candidates: Object.freeze([...candidateExpressions]),
    }),
    candidates: Object.freeze(evaluatedCandidates),
    winner,
    patch,
  });
}

/**
 * Apply a proposed repair patch in memory ONLY.
 * Validates exact `brokenSourceSha256` digest, exact span `beforeText` match,
 * resulting `repairedSourceSha256` digest, and Forma parse + typecheck.
 * Never writes to disk.
 */
export function applyRepairPatch(brokenSource, patch) {
  if (typeof brokenSource !== "string" || brokenSource.length === 0) {
    throw new RepairError("INVALID_SOURCE", "brokenSource must be a non-empty string.");
  }
  if (!patch || typeof patch !== "object") {
    throw new RepairError("INVALID_PATCH", "patch must be an object.");
  }

  const actualSha256 = sha256Digest(brokenSource);
  if (actualSha256 !== patch.brokenSourceSha256) {
    throw new RepairError(
      "STALE_SOURCE_DIGEST",
      `Broken source digest ${actualSha256} does not match patch.brokenSourceSha256 (${String(patch.brokenSourceSha256)}).`,
      { actual: actualSha256, expected: patch.brokenSourceSha256 },
    );
  }

  const { span, beforeText, afterText } = patch;
  if (
    !span ||
    !Number.isInteger(span.startOffset) ||
    !Number.isInteger(span.endOffset) ||
    span.startOffset < 0 ||
    span.endOffset <= span.startOffset ||
    span.endOffset > brokenSource.length
  ) {
    throw new RepairError("INVALID_AST_SPAN", `Patch contains invalid span: ${JSON.stringify(span)}`);
  }

  if (typeof beforeText !== "string" || typeof afterText !== "string") {
    throw new RepairError("INVALID_PATCH", "Patch must provide string beforeText and afterText.");
  }

  const actualBefore = brokenSource.slice(span.startOffset, span.endOffset);
  if (actualBefore !== beforeText) {
    throw new RepairError(
      "SPAN_TEXT_MISMATCH",
      `Span text "${actualBefore}" does not match patch.beforeText "${beforeText}".`,
      { actual: actualBefore, expected: beforeText },
    );
  }

  const repairedSource =
    brokenSource.slice(0, span.startOffset) + afterText + brokenSource.slice(span.endOffset);

  if (patch.repairedSourceSha256 !== undefined) {
    const repairedSha256 = sha256Digest(repairedSource);
    if (repairedSha256 !== patch.repairedSourceSha256) {
      throw new RepairError(
        "PATCH_DIGEST_MISMATCH",
        `Repaired source digest ${repairedSha256} does not match patch.repairedSourceSha256 (${String(patch.repairedSourceSha256)}).`,
        { actual: repairedSha256, expected: patch.repairedSourceSha256 },
      );
    }
  }

  const reparsed = parse({ source: repairedSource, sourceId: "repaired.lisp" });
  if (reparsed.diagnostics.length > 0) {
    throw new RepairError(
      "PARSE_FAILED",
      `Repaired source failed to parse: ${reparsed.diagnostics.map((d) => d.message).join("; ")}`,
      { diagnostics: reparsed.diagnostics },
    );
  }

  const checked = typecheck({ source: repairedSource, sourceId: "repaired.lisp" });
  if (checked.diagnostics.length > 0) {
    throw new RepairError(
      "CANDIDATE_TYPECHECK_FAILED",
      `Repaired source failed typecheck: ${checked.diagnostics.map((d) => d.message).join("; ")}`,
      { diagnostics: checked.diagnostics },
    );
  }

  return repairedSource;
}
