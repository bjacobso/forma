import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SemanticHost as TsLanguageHost } from "../src/ts-host.js";
import {
  SEMANTIC_RUNNER_VERSION,
  type SemanticCase,
  type SemanticCompareReport,
  type SemanticObservation,
} from "@forma-language/semantic";
import { compareRevisions } from "@forma-language/semantic";
import { createCandidate } from "../src/semantic/index.js";
import {
  SemanticRevisionStore,
  computeSourceDigest,
  type PinGraphInput,
} from "../src/semantic/revisions.js";
import { createSemanticRunner } from "../src/semantic/index.js";
import {
  SEMANTIC_CORPUS_DIGEST_PREFIX,
  SEMANTIC_POLICY_FINGERPRINT_PREFIX,
  SEMANTIC_REVIEW_PROPOSAL_DIGEST_PREFIX,
  SEMANTIC_REVIEW_PROPOSAL_VERSION,
  SemanticReviewError,
  buildReviewProposal,
  computeCorpusDigest,
  computePolicyFingerprint,
  computeProposalDigest,
  distinguishingWitnessFromRow,
  isRequirementOrTestModuleId,
  validateReviewProposal,
  type SemanticAffectedRequirement,
  type SemanticReviewProposal,
} from "../src/semantic/review.js";
import {
  buildExpenseCandidateASource,
  buildExpenseCandidateBSource,
  createExpenseCases,
  createExpenseCasesWithout,
  loadExpenseBasePolicySource,
  loadExpensePolicyTestSource,
  loadExpenseWrapperSource,
} from "./semantic-fixtures/expense-oracle.js";

const REVIEW_MODULE_PATH = resolve(
  import.meta.dirname,
  "../src/semantic/review.ts",
);

const EXPENSE_OBSERVATION: SemanticObservation = {
  moduleId: "observe.lisp",
  exportName: "observe-alice-sample",
};

function createExpensePinInput(
  policySource = loadExpenseBasePolicySource(),
  wrapperSource = loadExpenseWrapperSource(),
): PinGraphInput {
  return {
    entryModuleId: "observe.lisp",
    modules: [
      {
        moduleId: "policy.lisp",
        source: policySource,
      },
      {
        moduleId: "observe.lisp",
        source: wrapperSource,
        imports: [{ specifier: "./policy.lisp", resolvedModuleId: "policy.lisp" }],
      },
    ],
  };
}

function toSemanticCases(): readonly SemanticCase[] {
  return createExpenseCases().map((c) => ({ id: c.id, args: c.args }));
}

async function setupMealThresholdScenario() {
  const host = new TsLanguageHost();
  const store = new SemanticRevisionStore();
  const sessionId = "review-session-1";
  const cases = toSemanticCases();

  const basePolicySource = loadExpenseBasePolicySource();
  const candidateASource = buildExpenseCandidateASource(basePolicySource);
  const candidateBSource = buildExpenseCandidateBSource(basePolicySource);
  const policyTestSource = loadExpensePolicyTestSource();

  const baseRev = store.pin(sessionId, createExpensePinInput(basePolicySource));

  const candARes = await createCandidate(
    store,
    sessionId,
    {
      baseRevisionId: baseRev.handle,
      edits: [
        {
          moduleId: "policy.lisp",
          source: candidateASource,
          expectedSourceDigest: computeSourceDigest(basePolicySource),
        },
      ],
      label: "candidate-a (> 10000)",
      observation: EXPENSE_OBSERVATION,
      cases,
    },
    { host },
  );
  if (!candARes.ok) {
    throw new Error(`Candidate A failed: ${candARes.message}`);
  }

  const candBRes = await createCandidate(
    store,
    sessionId,
    {
      baseRevisionId: baseRev.handle,
      edits: [
        {
          moduleId: "policy.lisp",
          source: candidateBSource,
          expectedSourceDigest: computeSourceDigest(basePolicySource),
        },
      ],
      label: "candidate-b (>= 10000)",
      observation: EXPENSE_OBSERVATION,
      cases,
    },
    { host },
  );
  if (!candBRes.ok) {
    throw new Error(`Candidate B failed: ${candBRes.message}`);
  }

  const runner = createSemanticRunner(host, store.createResolver(sessionId));

  const baseToB = await compareRevisions(
    {
      left: baseRev.handle,
      right: candBRes.handle,
      observation: EXPENSE_OBSERVATION,
      cases,
    },
    runner,
  );
  const baseToA = await compareRevisions(
    {
      left: baseRev.handle,
      right: candARes.handle,
      observation: EXPENSE_OBSERVATION,
      cases,
    },
    runner,
  );
  const aToB = await compareRevisions(
    {
      left: candARes.handle,
      right: candBRes.handle,
      observation: EXPENSE_OBSERVATION,
      cases,
    },
    runner,
  );

  const aToBWitness = aToB.witnesses.find((w) => w.caseId === "meals:10000");
  if (!aToBWitness) {
    throw new Error("Expected distinguishing witness meals:10000 between A and B");
  }
  const witnessRow = baseToB.witnesses.find((w) => w.caseId === "meals:7501");
  if (!witnessRow) {
    throw new Error("Expected distinguishing witness meals:7501 between base and B");
  }
  const witnessCase = cases.find((c) => c.id === "meals:7501")!;

  const affectedRequirements: readonly SemanticAffectedRequirement[] = [
    {
      requirementId: "policy-test.lisp#meal-over-threshold",
      moduleId: "policy-test.lisp",
      name: "meal over threshold",
      status: "failed",
      reason:
        "Existing 7501c meal expectation requires manager approval; raising threshold to 10000c changes required-approvals to [].",
      caseId: "meals:7501",
      expectedSummary: '["manager"]',
      actualSummary: "[]",
    },
    {
      requirementId: "policy-test.lisp#other-manager-allowed",
      moduleId: "policy-test.lisp",
      name: "other manager allowed",
      status: "failed",
      reason:
        "Existing 7501c meal expectation checks bob manager eligibility; under 10000c threshold bob is no longer required.",
      caseId: "meals:7501",
      expectedSummary: "true",
      actualSummary: "false",
    },
  ];

  const proposedPolicyTestSource = policyTestSource
    .replace(
      '(is "meal over threshold" (required-approvals (sample 7501 "meals")) manager-only)',
      '(is "meal at new threshold" (required-approvals (sample 10000 "meals")) manager-only)',
    )
    .replace(
      '(is "other manager allowed" (approvable? (sample 7501 "meals") "bob" "manager") true)',
      '(is "other manager allowed" (approvable? (sample 10000 "meals") "bob" "manager") true)',
    );

  const proposal = buildReviewProposal({
    base: baseRev.handle,
    candidate: candBRes.handle,
    baseGraph: baseRev.graph,
    candidateGraph: candBRes.graph,
    observation: EXPENSE_OBSERVATION,
    comparison: baseToB,
    cases,
    distinguishingWitness: distinguishingWitnessFromRow(witnessRow, {
      args: witnessCase.args,
      source: "supplied",
      note: "Candidate A (> 10000) returns [] while Candidate B (>= 10000) requires manager approval at exactly $100.",
    }),
    affectedRequirements,
    capabilityChanges: [],
    proposedImplementationEdits: [
      {
        moduleId: "policy.lisp",
        baseSourceDigest: computeSourceDigest(basePolicySource),
        proposedSource: candidateBSource,
        summary: "Raise meal approval threshold from > 7500 to >= 10000 cents",
      },
    ],
    proposedRequirementEdits: [
      {
        moduleId: "policy-test.lisp",
        requirementId: "policy-test.lisp#meal-over-threshold",
        baseSourceDigest: computeSourceDigest(policyTestSource),
        proposedSource: proposedPolicyTestSource,
        rationale:
          "Update 7501c meal expectations to 10000c only after owner explicitly approves the requirement change.",
      },
    ],
    ownerQuestion: "Should a meal of exactly $100 require manager approval?",
    ownerAnswer: {
      answer: "Yes, a meal of exactly $100 should require manager approval.",
      chosenCandidateLabel: "candidate-b (>= 10000)",
      decidedBy: "expense-policy-owner",
      scripted: true,
      rationale: "Matches inclusive $100 approval policy.",
    },
  });

  return {
    host,
    store,
    sessionId,
    cases,
    basePolicySource,
    candidateASource,
    candidateBSource,
    policyTestSource,
    proposedPolicyTestSource,
    baseRev,
    candARes,
    candBRes,
    baseToB,
    baseToA,
    aToB,
    affectedRequirements,
    proposal,
  };
}

describe("Card 4B read-only review bundle & stale-proposal rejection", () => {
  it("builds and validates a complete Section 1 meal-threshold proposal with strict separation and zero mutations", async () => {
    const ctx = await setupMealThresholdScenario();
    const { proposal, store, sessionId, baseRev, candBRes, baseToB, cases } =
      ctx;

    expect(proposal.version).toBe(SEMANTIC_REVIEW_PROPOSAL_VERSION);
    expect(proposal.exportOnly).toBe(true);
    expect(proposal.transactionHandoff.mode).toBe("export-only");
    expect(proposal.transactionHandoff.requiresRevalidation).toBe(true);
    expect(proposal.transactionHandoff.mutatesStore).toBe(false);
    expect(proposal.transactionHandoff.gapSummary).toContain(
      "TransactionalStore",
    );

    expect(proposal.proposalDigest.startsWith(SEMANTIC_REVIEW_PROPOSAL_DIGEST_PREFIX)).toBe(true);
    expect(proposal.corpusDigest.startsWith(SEMANTIC_CORPUS_DIGEST_PREFIX)).toBe(true);
    expect(proposal.policyFingerprint.startsWith(SEMANTIC_POLICY_FINGERPRINT_PREFIX)).toBe(true);
    expect(proposal.comparisonDigest).toBe(baseToB.comparisonDigest);
    expect(proposal.runnerVersion).toBe(SEMANTIC_RUNNER_VERSION);

    // Distinguishing witness is meals:7501 (base -> B behavioral change), and A -> B disagrees on meals:10000.
    expect(ctx.aToB.witnesses.some((w) => w.caseId === "meals:10000")).toBe(true);
    expect(proposal.distinguishingWitness?.caseId).toBe("meals:7501");
    expect(proposal.distinguishingWitness?.args).toEqual([
      { kind: "int", value: 7501 },
      { kind: "string", value: "meals" },
    ]);

    // Affected requirements report the 7501c failures cleanly, separate from implementation edits.
    expect(proposal.affectedRequirements).toHaveLength(2);
    expect(proposal.affectedRequirements.map((r) => r.caseId)).toEqual([
      "meals:7501",
      "meals:7501",
    ]);
    expect(proposal.affectedRequirements.map((r) => r.name)).toEqual([
      "meal over threshold",
      "other manager allowed",
    ]);

    // Implementation edits touch policy.lisp ONLY; requirement edits are separate and never auto-applied.
    expect(proposal.proposedImplementationEdits).toHaveLength(1);
    expect(proposal.proposedImplementationEdits[0]!.moduleId).toBe("policy.lisp");
    expect(proposal.proposedRequirementEdits).toHaveLength(1);
    expect(proposal.proposedRequirementEdits[0]!.moduleId).toBe("policy-test.lisp");
    expect(proposal.proposedRequirementEdits[0]!.autoApply).toBe(false);

    // Owner question & scripted answer captured.
    expect(proposal.ownerQuestion).toBe(
      "Should a meal of exactly $100 require manager approval?",
    );
    expect(proposal.ownerAnswer?.scripted).toBe(true);
    expect(proposal.ownerAnswer?.chosenCandidateLabel).toBe(
      "candidate-b (>= 10000)",
    );

    // Dependency digests capture unedited transitive dependency observe.lisp.
    expect(proposal.dependencyDigests).toEqual([
      {
        moduleId: "observe.lisp",
        sourceDigest: computeSourceDigest(loadExpenseWrapperSource()),
        role: "module",
      },
    ]);

    // Revalidation passes against matching live context.
    const revisionsBefore = store.list(sessionId).length;
    const validation = validateReviewProposal(proposal, {
      currentBase: baseRev.graph,
      currentCandidate: candBRes.graph,
      currentComparison: baseToB,
      currentCases: cases,
      expectedRunnerVersion: SEMANTIC_RUNNER_VERSION,
      expectedPolicyFingerprint: proposal.policyFingerprint,
    });
    expect(validation).toEqual({
      ok: true,
      proposalDigest: proposal.proposalDigest,
      exportOnly: true,
    });

    // Strictly read-only: store contents untouched.
    expect(store.list(sessionId).length).toBe(revisionsBefore);
    expect(Object.isFrozen(proposal)).toBe(true);
    expect(Object.isFrozen(proposal.proposedImplementationEdits)).toBe(true);
    expect(Object.isFrozen(proposal.proposedRequirementEdits)).toBe(true);

    // Determinism across independent sessions with different opaque revision handle IDs.
    const proposalWithDifferentHandleIds = buildReviewProposal({
      base: { ...baseRev.handle, id: "rev:other-session:99" },
      candidate: { ...candBRes.handle, id: "rev:other-session:100" },
      baseGraph: baseRev.graph,
      candidateGraph: candBRes.graph,
      observation: EXPENSE_OBSERVATION,
      comparison: baseToB,
      cases,
      distinguishingWitness: proposal.distinguishingWitness,
      affectedRequirements: proposal.affectedRequirements,
      capabilityChanges: [],
      proposedImplementationEdits: [
        {
          moduleId: "policy.lisp",
          baseSourceDigest: computeSourceDigest(ctx.basePolicySource),
          proposedSource: ctx.candidateBSource,
          summary: "Raise meal approval threshold from > 7500 to >= 10000 cents",
        },
      ],
      proposedRequirementEdits: [
        {
          moduleId: "policy-test.lisp",
          requirementId: "policy-test.lisp#meal-over-threshold",
          baseSourceDigest: computeSourceDigest(ctx.policyTestSource),
          proposedSource: ctx.proposedPolicyTestSource,
          rationale:
            "Update 7501c meal expectations to 10000c only after owner explicitly approves the requirement change.",
        },
      ],
      ownerQuestion: proposal.ownerQuestion,
      ownerAnswer: proposal.ownerAnswer,
    });
    expect(proposalWithDifferentHandleIds.proposalDigest).toBe(
      proposal.proposalDigest,
    );
  });

  it("rejects stale base graphDigest, stale base profileDigest, and stale candidate head with semantic/stale-proposal", async () => {
    const ctx = await setupMealThresholdScenario();
    const { proposal, store, sessionId, baseRev, candARes, candBRes, baseToB, cases } =
      ctx;

    // 1. Base graph moved (policy.lisp changed on base branch after proposal was built).
    const movedBasePolicy = ctx.basePolicySource.replace(
      "(if (> expense.amount 7500)",
      "(if (> expense.amount 8000)",
    );
    const movedBase = store.pin(
      sessionId,
      createExpensePinInput(movedBasePolicy),
    );

    const staleBaseRes = validateReviewProposal(proposal, {
      currentBase: movedBase.graph,
      currentCandidate: candBRes.graph,
      currentComparison: baseToB,
      currentCases: cases,
    });
    expect(staleBaseRes.ok).toBe(false);
    if (!staleBaseRes.ok) {
      expect(staleBaseRes.issues.some((i) => i.code === "semantic/stale-proposal")).toBe(true);
      expect(
        staleBaseRes.issues.some((i) => i.path === "base.graphDigest"),
      ).toBe(true);
    }

    // 2. Base profileDigest changed (e.g. different languageProfile).
    const movedProfileBase = store.pin(sessionId, {
      ...createExpensePinInput(ctx.basePolicySource),
      languageProfile: "forma-2026-strict",
    });
    const staleProfileRes = validateReviewProposal(proposal, {
      currentBase: movedProfileBase.graph,
      currentCandidate: candBRes.graph,
    });
    expect(staleProfileRes.ok).toBe(false);
    if (!staleProfileRes.ok) {
      expect(
        staleProfileRes.issues.some(
          (i) =>
            i.code === "semantic/stale-proposal" &&
            i.path === "base.profileDigest",
        ),
      ).toBe(true);
    }

    // 3. Candidate head moved (candidate A instead of candidate B).
    const staleCandidateRes = validateReviewProposal(proposal, {
      currentBase: baseRev.graph,
      currentCandidate: candARes.graph,
    });
    expect(staleCandidateRes.ok).toBe(false);
    if (!staleCandidateRes.ok) {
      expect(
        staleCandidateRes.issues.some(
          (i) =>
            i.code === "semantic/stale-proposal" &&
            i.path === "candidate.graphDigest",
        ),
      ).toBe(true);
    }

    // 4. buildReviewProposal also rejects stale baseSourceDigest.
    expect(() =>
      buildReviewProposal({
        base: baseRev.handle,
        candidate: candBRes.handle,
        baseGraph: baseRev.graph,
        candidateGraph: candBRes.graph,
        observation: EXPENSE_OBSERVATION,
        comparison: baseToB,
        cases,
        proposedImplementationEdits: [
          {
            moduleId: "policy.lisp",
            baseSourceDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
            proposedSource: ctx.candidateBSource,
          },
        ],
      }),
    ).toThrowError(SemanticReviewError);
    try {
      buildReviewProposal({
        base: baseRev.handle,
        candidate: candBRes.handle,
        baseGraph: baseRev.graph,
        candidateGraph: candBRes.graph,
        observation: EXPENSE_OBSERVATION,
        comparison: baseToB,
        cases,
        proposedImplementationEdits: [
          {
            moduleId: "policy.lisp",
            baseSourceDigest: "sha256:stale",
            proposedSource: ctx.candidateBSource,
          },
        ],
      });
    } catch (err) {
      expect(err).toBeInstanceOf(SemanticReviewError);
      expect((err as SemanticReviewError).code).toBe("semantic/stale-proposal");
    }
  });

  it("rejects mismatched evidence, tampered proposal/source digests, altered corpus, and inconclusive comparisons with semantic/mismatched-evidence", async () => {
    const ctx = await setupMealThresholdScenario();
    const { proposal, baseRev, candBRes, baseToA, baseToB, cases } = ctx;

    // 1. Mismatched currentComparison (Base->A report supplied for Base->B proposal).
    const mismatchCmp = validateReviewProposal(proposal, {
      currentBase: baseRev.graph,
      currentCandidate: candBRes.graph,
      currentComparison: baseToA,
    });
    expect(mismatchCmp.ok).toBe(false);
    if (!mismatchCmp.ok) {
      expect(
        mismatchCmp.issues.some(
          (i) =>
            i.code === "semantic/mismatched-evidence" &&
            i.path === "comparisonDigest",
        ),
      ).toBe(true);
    }

    // 2. Mismatched expectedComparisonDigest.
    const mismatchDigest = validateReviewProposal(proposal, {
      currentBase: baseRev.graph,
      currentCandidate: candBRes.graph,
      expectedComparisonDigest: "cmp:v1:deadbeef",
    });
    expect(mismatchDigest.ok).toBe(false);
    if (!mismatchDigest.ok) {
      expect(
        mismatchDigest.issues.some(
          (i) => i.code === "semantic/mismatched-evidence",
        ),
      ).toBe(true);
    }

    // 3. Mismatched corpus (omitting 10000 from cases).
    const narrowerCases: readonly SemanticCase[] = createExpenseCasesWithout(
      10000,
    ).map((c) => ({ id: c.id, args: c.args }));
    expect(computeCorpusDigest(narrowerCases)).not.toBe(proposal.corpusDigest);
    const mismatchCorpus = validateReviewProposal(proposal, {
      currentBase: baseRev.graph,
      currentCandidate: candBRes.graph,
      currentCases: narrowerCases,
    });
    expect(mismatchCorpus.ok).toBe(false);
    if (!mismatchCorpus.ok) {
      expect(
        mismatchCorpus.issues.some(
          (i) =>
            i.code === "semantic/mismatched-evidence" &&
            i.path === "corpusDigest",
        ),
      ).toBe(true);
    }

    // 4. Mismatched policyFingerprint or runnerVersion.
    const differentPolicy = computePolicyFingerprint({
      baseProfileDigest: baseRev.handle.profileDigest,
      candidateProfileDigest: candBRes.handle.profileDigest,
      policyMetadata: { branch: "restricted" },
    });
    const mismatchPolicy = validateReviewProposal(proposal, {
      currentBase: baseRev.graph,
      currentCandidate: candBRes.graph,
      expectedPolicyFingerprint: differentPolicy,
      expectedRunnerVersion: "forma-semantic-runner/999",
    });
    expect(mismatchPolicy.ok).toBe(false);
    if (!mismatchPolicy.ok) {
      expect(
        mismatchPolicy.issues.filter(
          (i) => i.code === "semantic/mismatched-evidence",
        ).length,
      ).toBeGreaterThanOrEqual(2);
    }

    // 5. Tampered proposalDigest.
    const tamperedProposal: SemanticReviewProposal = {
      ...proposal,
      proposalDigest: "proposal:v1:tampered",
    };
    const tamperedRes = validateReviewProposal(tamperedProposal, {
      currentBase: baseRev.graph,
      currentCandidate: candBRes.graph,
    });
    expect(tamperedRes.ok).toBe(false);
    if (!tamperedRes.ok) {
      expect(
        tamperedRes.issues.some(
          (i) =>
            i.code === "semantic/mismatched-evidence" &&
            i.path === "proposalDigest",
        ),
      ).toBe(true);
    }

    // 6. Inconclusive comparison report rejected by buildReviewProposal.
    const inconclusiveReport: SemanticCompareReport = {
      ...baseToB,
      status: "inconclusive",
      unavailable: 1,
      equal: baseToB.equal - 1,
    };
    try {
      buildReviewProposal({
        base: baseRev.handle,
        candidate: candBRes.handle,
        baseGraph: baseRev.graph,
        candidateGraph: candBRes.graph,
        observation: EXPENSE_OBSERVATION,
        comparison: inconclusiveReport,
        cases,
        proposedImplementationEdits: [
          {
            moduleId: "policy.lisp",
            proposedSource: ctx.candidateBSource,
          },
        ],
      });
      expect.unreachable("Expected inconclusive comparison to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(SemanticReviewError);
      expect((err as SemanticReviewError).code).toBe(
        "semantic/mismatched-evidence",
      );
    }
  });

  it("rejects altered, missing, or newly introduced transitive dependencies with semantic/altered-dependency", async () => {
    const ctx = await setupMealThresholdScenario();
    const { proposal, baseRev, candBRes } = ctx;

    // 1. Transitive dependency observe.lisp digest changed externally.
    const alteredDepRes = validateReviewProposal(proposal, {
      currentBase: baseRev.handle,
      currentCandidate: candBRes.handle,
      currentDependencyDigests: [
        {
          moduleId: "observe.lisp",
          sourceDigest: computeSourceDigest(
            `${loadExpenseWrapperSource()}\n;; altered transitive wrapper`,
          ),
          role: "module",
        },
      ],
    });
    expect(alteredDepRes.ok).toBe(false);
    if (!alteredDepRes.ok) {
      expect(
        alteredDepRes.issues.some(
          (i) =>
            i.code === "semantic/altered-dependency" &&
            i.path === "dependencyDigests.observe.lisp",
        ),
      ).toBe(true);
    }

    // 2. Newly introduced unpinned prelude dependency appears in current context.
    const extraDepRes = validateReviewProposal(proposal, {
      currentBase: baseRev.handle,
      currentCandidate: candBRes.handle,
      currentDependencyDigests: [
        ...proposal.dependencyDigests,
        {
          moduleId: "extra-prelude",
          sourceDigest: computeSourceDigest("(define injected 1)"),
          role: "prelude",
        },
      ],
    });
    expect(extraDepRes.ok).toBe(false);
    if (!extraDepRes.ok) {
      expect(
        extraDepRes.issues.some(
          (i) =>
            i.code === "semantic/altered-dependency" &&
            i.path === "dependencyDigests.extra-prelude",
        ),
      ).toBe(true);
    }

    // 3. Pinned dependency missing from current dependency set.
    const missingDepRes = validateReviewProposal(proposal, {
      currentBase: baseRev.handle,
      currentCandidate: candBRes.handle,
      currentDependencyDigests: [
        {
          moduleId: "unrelated.lisp",
          sourceDigest: computeSourceDigest("(define x 1)"),
          role: "module",
        },
      ],
    });
    expect(missingDepRes.ok).toBe(false);
    if (!missingDepRes.ok) {
      expect(
        missingDepRes.issues.some(
          (i) =>
            i.code === "semantic/altered-dependency" &&
            i.path === "dependencyDigests.observe.lisp",
        ),
      ).toBe(true);
    }
  });

  it("rejects attempted silent requirement/test rewrites inside proposedImplementationEdits with semantic/requirement-rewrite-rejected", async () => {
    const ctx = await setupMealThresholdScenario();
    const {
      proposal,
      baseRev,
      candBRes,
      baseToB,
      cases,
      candidateBSource,
      proposedPolicyTestSource,
      affectedRequirements,
    } = ctx;

    expect(isRequirementOrTestModuleId("policy-test.lisp")).toBe(true);
    expect(isRequirementOrTestModuleId("tests/expense.lisp")).toBe(true);
    expect(isRequirementOrTestModuleId("requirements.lisp")).toBe(true);
    expect(isRequirementOrTestModuleId("policy.lisp")).toBe(false);

    // 1. buildReviewProposal rejects policy-test.lisp inside proposedImplementationEdits.
    try {
      buildReviewProposal({
        base: baseRev.handle,
        candidate: candBRes.handle,
        baseGraph: baseRev.graph,
        candidateGraph: candBRes.graph,
        observation: EXPENSE_OBSERVATION,
        comparison: baseToB,
        cases,
        affectedRequirements,
        proposedImplementationEdits: [
          {
            moduleId: "policy.lisp",
            proposedSource: candidateBSource,
          },
          {
            moduleId: "policy-test.lisp",
            proposedSource: proposedPolicyTestSource,
          },
        ],
      });
      expect.unreachable("Expected silent requirement rewrite to be rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(SemanticReviewError);
      expect((err as SemanticReviewError).code).toBe(
        "semantic/requirement-rewrite-rejected",
      );
    }

    // 2. buildReviewProposal rejects custom requirement module listed in requirementModuleIds.
    try {
      buildReviewProposal({
        base: baseRev.handle,
        candidate: candBRes.handle,
        baseGraph: baseRev.graph,
        candidateGraph: candBRes.graph,
        observation: EXPENSE_OBSERVATION,
        comparison: baseToB,
        cases,
        requirementModuleIds: ["invariants.lisp"],
        proposedImplementationEdits: [
          {
            moduleId: "invariants.lisp",
            proposedSource: "(define always-ok true)",
          },
        ],
      });
      expect.unreachable("Expected custom requirement module rewrite to be rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(SemanticReviewError);
      expect((err as SemanticReviewError).code).toBe(
        "semantic/requirement-rewrite-rejected",
      );
    }

    // 3. validateReviewProposal rejects a crafted proposal that sneaks policy-test.lisp
    //    into proposedImplementationEdits even with a freshly recomputed proposalDigest.
    const craftedBody: Omit<SemanticReviewProposal, "proposalDigest"> = {
      ...proposal,
      proposedImplementationEdits: [
        ...proposal.proposedImplementationEdits,
        {
          moduleId: "policy-test.lisp",
          proposedSourceDigest: computeSourceDigest(proposedPolicyTestSource),
          proposedSource: proposedPolicyTestSource,
        },
      ],
    };
    const craftedProposal: SemanticReviewProposal = {
      ...craftedBody,
      proposalDigest: computeProposalDigest(craftedBody),
    };
    const rewriteValidation = validateReviewProposal(craftedProposal, {
      currentBase: baseRev.graph,
      currentCandidate: candBRes.graph,
      currentComparison: baseToB,
      currentCases: cases,
    });
    expect(rewriteValidation.ok).toBe(false);
    if (!rewriteValidation.ok) {
      expect(
        rewriteValidation.issues.some(
          (i) => i.code === "semantic/requirement-rewrite-rejected",
        ),
      ).toBe(true);
    }

    // 4. validateReviewProposal rejects any proposedRequirementEdit with autoApply !== false.
    const autoApplyBody = {
      ...proposal,
      proposedRequirementEdits: [
        {
          ...proposal.proposedRequirementEdits[0]!,
          autoApply: true as unknown as false,
        },
      ],
    };
    const autoApplyProposal: SemanticReviewProposal = {
      ...autoApplyBody,
      proposalDigest: computeProposalDigest(autoApplyBody),
    };
    const autoApplyValidation = validateReviewProposal(autoApplyProposal, {
      currentBase: baseRev.graph,
      currentCandidate: candBRes.graph,
    });
    expect(autoApplyValidation.ok).toBe(false);
    if (!autoApplyValidation.ok) {
      expect(
        autoApplyValidation.issues.some(
          (i) =>
            i.code === "semantic/requirement-rewrite-rejected" &&
            i.path === "proposedRequirementEdits[0].autoApply",
        ),
      ).toBe(true);
    }
  });

  it("keeps packages/semantic-host/src/semantic/review.ts 100% browser-safe (zero node:* imports)", () => {
    const source = readFileSync(REVIEW_MODULE_PATH, "utf8");
    expect(source).not.toMatch(/from\s+["']node:/);
    expect(source).not.toMatch(/require\(\s*["']node:/);
    expect(source).not.toMatch(/import\(\s*["']node:/);
  });
});
