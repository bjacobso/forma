import { SemanticJsonAbi as JsonAbi } from "../src/json-abi.js";
import { createSemanticRepl as createRepl } from "../src/repl.js";
import { describe, expect, test } from "vitest";
import { acrossTransports } from "./semantic-fixtures/transports.js";
import type {
  SemanticCompareReport,
  SemanticRevisionHandle,
} from "@forma-language/semantic";
import type { SemanticDistinguishReport } from "@forma-language/semantic";
import type {
  SemanticReviewProposal,
  SemanticReviewValidationResult,
} from "../src/semantic/review.js";
import type {
  SemanticArgDomain,
  SemanticDistinguishOpResult,
  SemanticProposeOpResult,
} from "../src/types.js";
import {
  EXPENSE_CATEGORIES,
  buildExpenseCandidateASource,
  buildExpenseCandidateBSource,
  createExpenseCases,
  createExpenseCasesWithout,
  loadExpenseBasePolicySource,
  loadExpenseWrapperSource,
} from "./semantic-fixtures/expense-oracle.js";

interface CanonicalRevisionIdentity {
  readonly graphDigest: string;
  readonly profileDigest: string;
}

interface CanonicalCompareReport
  extends Omit<SemanticCompareReport, "left" | "right"> {
  readonly left: CanonicalRevisionIdentity;
  readonly right: CanonicalRevisionIdentity;
}

interface CanonicalDistinguishReport
  extends Omit<SemanticDistinguishReport, "report"> {
  readonly report: CanonicalCompareReport;
}

interface CanonicalDistinguishPayload {
  readonly ok: true;
  readonly report: CanonicalDistinguishReport;
  readonly diagnostics: readonly unknown[];
}

interface CanonicalReviewProposal
  extends Omit<SemanticReviewProposal, "base" | "candidate"> {
  readonly base: CanonicalRevisionIdentity;
  readonly candidate: CanonicalRevisionIdentity;
}

interface CanonicalProposeBuildPayload {
  readonly ok: true;
  readonly proposal: CanonicalReviewProposal;
  readonly validation: SemanticReviewValidationResult;
  readonly diagnostics: readonly unknown[];
}

interface CanonicalProposeValidateOkPayload {
  readonly ok: true;
  readonly validation: SemanticReviewValidationResult;
  readonly diagnostics: readonly unknown[];
}

interface CanonicalProposeFailurePayload {
  readonly ok: false;
  readonly code: string;
  readonly validationOk: boolean | undefined;
  readonly issueCodes: readonly string[] | undefined;
}

interface ReviewCapture {
  readonly fixedCompareChanged: number;
  readonly distinguish: CanonicalDistinguishPayload;
  readonly proposeBuild: CanonicalProposeBuildPayload;
  readonly proposeValidateOk: CanonicalProposeValidateOkPayload;
  readonly proposeValidateStale: CanonicalProposeFailurePayload;
  readonly proposeBuildSilentReqRewrite: CanonicalProposeFailurePayload;
  readonly proposeValidateSilentReqRewrite: CanonicalProposeFailurePayload;
}

const EXPENSE_OBSERVATION = {
  moduleId: "observe.lisp",
  exportName: "observe-alice-sample",
} as const;

const EXPENSE_ARG_DOMAINS: readonly SemanticArgDomain[] = [
  { kind: "int", min: 0 },
  {
    kind: "finite",
    values: EXPENSE_CATEGORIES.map((category) => ({
      kind: "string" as const,
      value: category,
    })),
  },
];

const OWNER_QUESTION = "Should a $100.00 meal require manager approval?";
const OWNER_ANSWER = {
  answer: "No, strictly above $100.00 (> 10000 cents).",
  chosenCandidateLabel: "candidate-a",
} as const;

const POLICY_TEST_BASE = [
  '(import "./policy.lisp" [required-approvals])',
  "(export test-ok)",
  "(define test-ok true)",
  "",
].join("\n");

const POLICY_TEST_REWRITTEN = [
  '(import "./policy.lisp" [required-approvals])',
  "(export test-ok)",
  "(define test-ok false)",
  "",
].join("\n");

function stripHandleId(handle: SemanticRevisionHandle): CanonicalRevisionIdentity {
  return {
    graphDigest: handle.graphDigest,
    profileDigest: handle.profileDigest,
  };
}

function canonicalizeCompareReport(report: SemanticCompareReport): CanonicalCompareReport {
  const { left, right, ...rest } = report;
  return {
    ...rest,
    left: stripHandleId(left),
    right: stripHandleId(right),
  };
}

function canonicalizeDistinguish(
  result: SemanticDistinguishOpResult,
): CanonicalDistinguishPayload {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`Expected ok distinguish result, got ${result.code}: ${result.message}`);
  }
  const { report: innerCompare, ...rest } = result.report;
  return {
    ok: true,
    report: {
      ...rest,
      report: canonicalizeCompareReport(innerCompare),
    },
    diagnostics: result.diagnostics,
  };
}

function canonicalizeProposal(proposal: SemanticReviewProposal): CanonicalReviewProposal {
  const { base, candidate, ...rest } = proposal;
  return {
    ...rest,
    base: stripHandleId(base),
    candidate: stripHandleId(candidate),
  };
}

function canonicalizeProposeBuild(
  result: SemanticProposeOpResult,
): CanonicalProposeBuildPayload {
  expect(result.ok).toBe(true);
  if (!result.ok || !result.proposal) {
    throw new Error(
      `Expected ok propose build result with proposal, got ${JSON.stringify(result)}`,
    );
  }
  return {
    ok: true,
    proposal: canonicalizeProposal(result.proposal),
    validation: result.validation,
    diagnostics: result.diagnostics,
  };
}

function canonicalizeProposeValidateOk(
  result: SemanticProposeOpResult,
): CanonicalProposeValidateOkPayload {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`Expected ok propose validate result, got ${result.code}: ${result.message}`);
  }
  expect(result.proposal).toBeUndefined();
  return {
    ok: true,
    validation: result.validation,
    diagnostics: result.diagnostics,
  };
}

function canonicalizeProposeFailure(
  result: SemanticProposeOpResult,
): CanonicalProposeFailurePayload {
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error("Expected failed propose result, got ok: true");
  }
  return {
    ok: false,
    code: result.code,
    validationOk: result.validation?.ok,
    issueCodes:
      result.validation && !result.validation.ok
        ? result.validation.issues.map((issue) => issue.code)
        : undefined,
  };
}

function injectSilentPolicyTestEdit(proposal: SemanticReviewProposal): SemanticReviewProposal {
  const firstEdit = proposal.proposedImplementationEdits[0];
  if (!firstEdit) {
    throw new Error("Expected at least one proposedImplementationEdit");
  }
  return {
    ...proposal,
    proposedImplementationEdits: [
      ...proposal.proposedImplementationEdits,
      {
        ...firstEdit,
        moduleId: "policy-test.lisp",
        proposedSource: POLICY_TEST_REWRITTEN,
      },
    ],
  };
}

describe("review parity across SDK, JSON ABI, MCP and REPL", () => {
  test("exact canonical payload parity across SDK, MCP (in-memory & disk-path), and REPL --json for semanticDistinguish and semanticPropose (build & validateProposal modes)", async () => {
    const basePolicy = loadExpenseBasePolicySource();
    const candidateAPolicy = buildExpenseCandidateASource(basePolicy);
    const candidateBPolicy = buildExpenseCandidateBSource(basePolicy);
    const observeSource = loadExpenseWrapperSource();

    const withheldCases = createExpenseCasesWithout(10000).map((c) => ({
      id: c.id,
      args: c.args,
    }));
    const fullCases = createExpenseCases().map((c) => ({
      id: c.id,
      args: c.args,
    }));

    expect(withheldCases).toHaveLength(28);
    expect(withheldCases.some((c) => c.id === "meals:10000")).toBe(false);
    expect(fullCases).toHaveLength(32);

    const [sdk, mcpInMemory, mcpDiskPath, repl] = await acrossTransports(async (host, sessionId): Promise<ReviewCapture> => {
      const pinRes = await host.semanticPin({
        sessionId,
        entryModuleId: "observe.lisp",
        modules: [
          { sourceId: "policy.lisp", source: basePolicy },
          { sourceId: "observe.lisp", source: observeSource },
        ],
        label: "base",
      });
      expect(pinRes.ok).toBe(true);
      if (!pinRes.ok) throw new Error(pinRes.message);
      const baseRev = pinRes.revision;

      const tryARes = await host.semanticTry({
        sessionId,
        base: baseRev,
        label: "candidate-a",
        edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candidateAPolicy }],
      });
      expect(tryARes.ok).toBe(true);
      if (!tryARes.ok) throw new Error(tryARes.message);
      const revA = tryARes.revision;

      const tryBRes = await host.semanticTry({
        sessionId,
        base: baseRev,
        label: "candidate-b",
        edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candidateBPolicy }],
      });
      expect(tryBRes.ok).toBe(true);
      if (!tryBRes.ok) throw new Error(tryBRes.message);
      const revB = tryBRes.revision;

      // 1. Fixed-corpus compare omitting 10000 sees 0 changes; semanticDistinguish discovers meals:10000
      const fixedCmpRes = await host.semanticCompare({
        sessionId,
        left: revA,
        right: revB,
        observation: EXPENSE_OBSERVATION,
        cases: withheldCases,
      });
      expect(fixedCmpRes.ok).toBe(true);
      if (!fixedCmpRes.ok) throw new Error(fixedCmpRes.message);

      const distRes = await host.semanticDistinguish({
        sessionId,
        left: revA,
        right: revB,
        observation: EXPENSE_OBSERVATION,
        argDomains: EXPENSE_ARG_DOMAINS,
        seedCases: withheldCases,
      });
      const distinguish = canonicalizeDistinguish(distRes);

      // 2. Compare base -> candidate-a on full 32-case corpus, then build review proposal
      const baseToACmpRes = await host.semanticCompare({
        sessionId,
        left: baseRev,
        right: revA,
        observation: EXPENSE_OBSERVATION,
        cases: fullCases,
      });
      expect(baseToACmpRes.ok).toBe(true);
      if (!baseToACmpRes.ok) throw new Error(baseToACmpRes.message);

      const proposeBuildRes = await host.semanticPropose({
        sessionId,
        base: baseRev,
        candidate: revA,
        evidence: baseToACmpRes.report.comparisonDigest,
        distinguishingCaseId: "meals:10000",
        ownerQuestion: OWNER_QUESTION,
        ownerAnswer: OWNER_ANSWER,
      });
      const proposeBuild = canonicalizeProposeBuild(proposeBuildRes);
      if (!proposeBuildRes.ok || !proposeBuildRes.proposal) throw new Error("unreachable");
      const exportedProposal = proposeBuildRes.proposal;

      // 3. Validate mode: succeeds against matching live base & candidate
      const validateOkRes = await host.semanticPropose({
        sessionId,
        base: baseRev,
        candidate: revA,
        validateProposal: exportedProposal,
      });
      const proposeValidateOk = canonicalizeProposeValidateOk(validateOkRes);

      // 4. Validate mode: rejects stale proposal against altered base
      const alteredBaseRes = await host.semanticPin({
        sessionId,
        entryModuleId: "observe.lisp",
        modules: [
          { sourceId: "policy.lisp", source: `${basePolicy}\n;; base moved forward\n` },
          { sourceId: "observe.lisp", source: observeSource },
        ],
        label: "base-altered",
      });
      expect(alteredBaseRes.ok).toBe(true);
      if (!alteredBaseRes.ok) throw new Error(alteredBaseRes.message);

      const validateStaleRes = await host.semanticPropose({
        sessionId,
        base: alteredBaseRes.revision,
        candidate: revA,
        validateProposal: exportedProposal,
      });
      const proposeValidateStale = canonicalizeProposeFailure(validateStaleRes);

      // 5. Reject silent policy-test.lisp rewrite (both build mode and validateProposal mode)
      const pinTestsRes = await host.semanticPin({
        sessionId,
        entryModuleId: "observe.lisp",
        modules: [
          { sourceId: "policy.lisp", source: basePolicy },
          { sourceId: "observe.lisp", source: observeSource },
          { sourceId: "policy-test.lisp", source: POLICY_TEST_BASE },
        ],
        label: "base-with-tests",
      });
      expect(pinTestsRes.ok).toBe(true);
      if (!pinTestsRes.ok) throw new Error(pinTestsRes.message);

      const tryRewriteTestRes = await host.semanticTry({
        sessionId,
        base: pinTestsRes.revision,
        label: "cand-rewrite-test",
        edits: [
          { kind: "replace-source", moduleId: "policy.lisp", source: candidateAPolicy },
          { kind: "replace-source", moduleId: "policy-test.lisp", source: POLICY_TEST_REWRITTEN },
        ],
      });
      expect(tryRewriteTestRes.ok).toBe(true);
      if (!tryRewriteTestRes.ok) throw new Error(tryRewriteTestRes.message);

      const cmpTestsRes = await host.semanticCompare({
        sessionId,
        left: pinTestsRes.revision,
        right: tryRewriteTestRes.revision,
        observation: EXPENSE_OBSERVATION,
        cases: fullCases,
      });
      expect(cmpTestsRes.ok).toBe(true);
      if (!cmpTestsRes.ok) throw new Error(cmpTestsRes.message);

      const buildSilentReqRes = await host.semanticPropose({
        sessionId,
        base: pinTestsRes.revision,
        candidate: tryRewriteTestRes.revision,
        observation: EXPENSE_OBSERVATION,
        comparison: cmpTestsRes.report,
        cases: fullCases,
      });
      const proposeBuildSilentReqRewrite = canonicalizeProposeFailure(buildSilentReqRes);

      const validateSilentReqRes = await host.semanticPropose({
        sessionId,
        base: baseRev,
        candidate: revA,
        validateProposal: injectSilentPolicyTestEdit(exportedProposal),
      });
      const proposeValidateSilentReqRewrite = canonicalizeProposeFailure(validateSilentReqRes);

      return {
        fixedCompareChanged: fixedCmpRes.report.changed,
        distinguish,
        proposeBuild,
        proposeValidateOk,
        proposeValidateStale,
        proposeBuildSilentReqRewrite,
        proposeValidateSilentReqRewrite,
      };
    });

    // 2. Explicit field-level assertions on semanticDistinguish parity
    expect(sdk.fixedCompareChanged).toBe(0);
    for (const run of [sdk, mcpInMemory, mcpDiskPath, repl]) {
      const dist = run.distinguish.report;
      expect(dist.scope).toBe("generated");
      expect(dist.status).toBe("complete");
      expect(dist.report.scope).toBe("generated");
      expect(dist.report.changed).toBe(1);
      expect(dist.report.comparisonDigest).toMatch(/^cmp:v1:[0-9a-f]{64}$/u);
      expect(dist.extractedBoundaries[0]).toMatchObject({
        value: 10000,
        differsBetweenRevisions: true,
        leftOperators: [">"],
        rightOperators: [">="],
      });
      expect(dist.smallestObservedWitness).toMatchObject({
        args: [
          { kind: "int", value: 10000 },
          { kind: "string", value: "meals" },
        ],
        shrunk: false,
      });
      expect(dist.smallestObservedWitness?.left).not.toEqual(
        dist.smallestObservedWitness?.right,
      );
    }

    expect(mcpInMemory.distinguish.report.smallestObservedWitness).toEqual(
      sdk.distinguish.report.smallestObservedWitness,
    );
    expect(repl.distinguish.report.smallestObservedWitness).toEqual(
      sdk.distinguish.report.smallestObservedWitness,
    );
    expect(mcpInMemory.distinguish.report.extractedBoundaries).toEqual(
      sdk.distinguish.report.extractedBoundaries,
    );
    expect(repl.distinguish.report.extractedBoundaries).toEqual(
      sdk.distinguish.report.extractedBoundaries,
    );
    expect(mcpInMemory.distinguish.report.report.comparisonDigest).toBe(
      sdk.distinguish.report.report.comparisonDigest,
    );
    expect(repl.distinguish.report.report.comparisonDigest).toBe(
      sdk.distinguish.report.report.comparisonDigest,
    );

    // 3. Explicit field-level assertions on semanticPropose build mode parity
    for (const run of [sdk, mcpInMemory, mcpDiskPath, repl]) {
      const proposal = run.proposeBuild.proposal;
      expect(proposal.proposalDigest).toMatch(/^proposal:v1:[0-9a-f]{64}$/u);
      expect(proposal.exportOnly).toBe(true);
      expect(proposal.transactionHandoff).toMatchObject({
        mode: "export-only",
        requiresRevalidation: true,
        mutatesStore: false,
      });
      expect(proposal.proposedImplementationEdits.map((e) => e.moduleId)).toEqual(["policy.lisp"]);
      expect(proposal.proposedRequirementEdits).toEqual([]);
      expect(proposal.distinguishingWitness?.caseId).toBe("meals:10000");
      expect(run.proposeBuild.validation).toMatchObject({
        ok: true,
        exportOnly: true,
      });
    }

    expect(mcpInMemory.proposeBuild.proposal.proposalDigest).toBe(
      sdk.proposeBuild.proposal.proposalDigest,
    );
    expect(repl.proposeBuild.proposal.proposalDigest).toBe(
      sdk.proposeBuild.proposal.proposalDigest,
    );
    expect(mcpInMemory.proposeBuild.proposal.proposedImplementationEdits).toEqual(
      sdk.proposeBuild.proposal.proposedImplementationEdits,
    );
    expect(repl.proposeBuild.proposal.proposedImplementationEdits).toEqual(
      sdk.proposeBuild.proposal.proposedImplementationEdits,
    );
    expect(mcpInMemory.proposeBuild.proposal.proposedRequirementEdits).toEqual(
      sdk.proposeBuild.proposal.proposedRequirementEdits,
    );
    expect(repl.proposeBuild.proposal.proposedRequirementEdits).toEqual(
      sdk.proposeBuild.proposal.proposedRequirementEdits,
    );

    // 4. Explicit field-level assertions on semanticPropose validateProposal mode & rejections
    for (const run of [sdk, mcpInMemory, mcpDiskPath, repl]) {
      expect(run.proposeValidateOk.validation).toMatchObject({
        ok: true,
        exportOnly: true,
      });
      expect(run.proposeValidateStale.code).toBe("semantic/stale-proposal");
      expect(run.proposeValidateStale.validationOk).toBe(false);
      expect(run.proposeBuildSilentReqRewrite.code).toBe(
        "semantic/requirement-rewrite-rejected",
      );
      expect(run.proposeValidateSilentReqRewrite.code).toBe(
        "semantic/requirement-rewrite-rejected",
      );
      expect(run.proposeValidateSilentReqRewrite.validationOk).toBe(false);
    }
  }, 180_000);

  test("fresh REPL session discovers :distinguish and :propose from :help alone", async () => {
    const repl = createRepl(new JsonAbi());
    const help = await repl.call({ input: ":help" });
    expect(help.result.ok).toBe(true);
    expect(help.text).toContain(":distinguish");
    expect(help.text).toContain(":propose");
    expect(help.text).toContain("--json");
  });
});
