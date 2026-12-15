import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, test } from "vitest";
import { createMcpServer } from "../src/cli/mcp.js";
import { JsonAbi } from "../src/json-abi.js";
import { createRepl } from "../src/repl.js";
import type {
  SemanticCompareReport,
  SemanticRevisionHandle,
} from "../src/semantic/contract.js";
import type { SemanticDistinguishReport } from "../src/semantic/distinguish.js";
import type {
  SemanticReviewProposal,
  SemanticReviewValidationResult,
} from "../src/semantic/review.js";
import { TsLanguageHost } from "../src/ts-host.js";
import type {
  SemanticArgDomain,
  SemanticCompareOpResult,
  SemanticDistinguishOpResult,
  SemanticPinResult,
  SemanticProposeOpResult,
  SemanticTryResult,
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

interface G4aTransportCapture {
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

async function runViaSdk(
  basePolicy: string,
  candidateAPolicy: string,
  candidateBPolicy: string,
  observeSource: string,
  withheldCases: readonly { readonly id: string; readonly args: readonly unknown[] }[],
  fullCases: readonly { readonly id: string; readonly args: readonly unknown[] }[],
): Promise<G4aTransportCapture> {
  const host = new TsLanguageHost();
  const { sessionId } = await host.openSession({});
  try {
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
      cases: withheldCases as never,
    });
    expect(fixedCmpRes.ok).toBe(true);
    if (!fixedCmpRes.ok) throw new Error(fixedCmpRes.message);

    const distRes = await host.semanticDistinguish({
      sessionId,
      left: revA,
      right: revB,
      observation: EXPENSE_OBSERVATION,
      argDomains: EXPENSE_ARG_DOMAINS,
      seedCases: withheldCases as never,
    });
    const distinguish = canonicalizeDistinguish(distRes);

    // 2. Compare base -> candidate-a on full 32-case corpus, then build review proposal
    const baseToACmpRes = await host.semanticCompare({
      sessionId,
      left: baseRev,
      right: revA,
      observation: EXPENSE_OBSERVATION,
      cases: fullCases as never,
    });
    expect(baseToACmpRes.ok).toBe(true);
    if (!baseToACmpRes.ok) throw new Error(baseToACmpRes.message);

    const proposeBuildRes = await host.semanticPropose({
      sessionId,
      base: baseRev,
      candidate: revA,
      observation: EXPENSE_OBSERVATION,
      comparison: baseToACmpRes.report,
      cases: fullCases as never,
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
      cases: fullCases as never,
    });
    expect(cmpTestsRes.ok).toBe(true);
    if (!cmpTestsRes.ok) throw new Error(cmpTestsRes.message);

    const buildSilentReqRes = await host.semanticPropose({
      sessionId,
      base: pinTestsRes.revision,
      candidate: tryRewriteTestRes.revision,
      observation: EXPENSE_OBSERVATION,
      comparison: cmpTestsRes.report,
      cases: fullCases as never,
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
  } finally {
    await host.closeSession({ sessionId });
  }
}

async function callMcpTool(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.content).toEqual([
    expect.objectContaining({ type: "text", text: expect.any(String) }),
  ]);
  return {
    isError: result.isError === true,
    data: result.structuredContent as Record<string, unknown>,
  };
}

async function runViaMcp(
  basePolicy: string,
  candidateAPolicy: string,
  candidateBPolicy: string,
  observeSource: string,
  withheldCases: readonly unknown[],
  fullCases: readonly unknown[],
  mode: "in-memory" | "disk-path",
): Promise<G4aTransportCapture> {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "forma-g4a-mcp-")));
  if (mode === "disk-path") {
    writeFileSync(join(rootDir, "policy.lisp"), basePolicy, "utf8");
    writeFileSync(join(rootDir, "observe.lisp"), observeSource, "utf8");
  }

  const abi = new JsonAbi();
  const srv = await createMcpServer(abi, { root: rootDir });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "forma-g4a-parity", version: "1.0.0" });
  await Promise.all([srv.server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const snapBefore = await callMcpTool(client, "get_snapshot", { branch: "main" });
    expect(snapBefore.isError).toBe(false);
    const headHashBefore = (snapBefore.data.snapshot as { hash: string }).hash;

    const pinArgs =
      mode === "disk-path"
        ? { path: "observe.lisp", label: "base" }
        : {
            entryModuleId: "observe.lisp",
            modules: [
              { sourceId: "policy.lisp", source: basePolicy },
              { sourceId: "observe.lisp", source: observeSource },
            ],
            label: "base",
          };

    const pinCall = await callMcpTool(client, "semantic_pin", pinArgs);
    expect(pinCall.isError).toBe(false);
    const pinRes = pinCall.data as unknown as SemanticPinResult;
    if (!pinRes.ok) throw new Error(pinRes.message);
    const baseRev = pinRes.revision;

    const tryACall = await callMcpTool(client, "semantic_try", {
      base: baseRev,
      label: "candidate-a",
      edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candidateAPolicy }],
    });
    expect(tryACall.isError).toBe(false);
    const tryARes = tryACall.data as unknown as SemanticTryResult;
    if (!tryARes.ok) throw new Error(tryARes.message);
    const revA = tryARes.revision;

    const tryBCall = await callMcpTool(client, "semantic_try", {
      base: baseRev,
      label: "candidate-b",
      edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candidateBPolicy }],
    });
    expect(tryBCall.isError).toBe(false);
    const tryBRes = tryBCall.data as unknown as SemanticTryResult;
    if (!tryBRes.ok) throw new Error(tryBRes.message);
    const revB = tryBRes.revision;

    // 1. Fixed-corpus compare omitting 10000 sees 0 changes; semantic_distinguish discovers meals:10000
    const fixedCmpCall = await callMcpTool(client, "semantic_compare", {
      left: revA,
      right: revB,
      observation: EXPENSE_OBSERVATION,
      cases: withheldCases,
    });
    expect(fixedCmpCall.isError).toBe(false);
    const fixedCmpRes = fixedCmpCall.data as unknown as SemanticCompareOpResult;
    if (!fixedCmpRes.ok) throw new Error(fixedCmpRes.message);

    const distCall = await callMcpTool(client, "semantic_distinguish", {
      left: revA,
      right: revB,
      observation: EXPENSE_OBSERVATION,
      argDomains: EXPENSE_ARG_DOMAINS,
      seedCases: withheldCases,
    });
    expect(distCall.isError).toBe(false);
    expect(distCall.data.truncated).toBe(false);
    const distinguish = canonicalizeDistinguish(
      distCall.data as unknown as SemanticDistinguishOpResult,
    );

    // 2. Compare base -> candidate-a on full 32-case corpus, then build review proposal
    const baseToACmpCall = await callMcpTool(client, "semantic_compare", {
      left: baseRev,
      right: revA,
      observation: EXPENSE_OBSERVATION,
      cases: fullCases,
    });
    expect(baseToACmpCall.isError).toBe(false);
    const baseToACmpRes = baseToACmpCall.data as unknown as SemanticCompareOpResult;
    if (!baseToACmpRes.ok) throw new Error(baseToACmpRes.message);

    const proposeBuildCall = await callMcpTool(client, "semantic_propose", {
      base: baseRev,
      candidate: revA,
      observation: EXPENSE_OBSERVATION,
      comparison: baseToACmpRes.report,
      cases: fullCases,
      distinguishingCaseId: "meals:10000",
      ownerQuestion: OWNER_QUESTION,
      ownerAnswer: OWNER_ANSWER,
    });
    expect(proposeBuildCall.isError).toBe(false);
    expect(proposeBuildCall.data.truncated).toBe(false);
    const proposeBuildRes = proposeBuildCall.data as unknown as SemanticProposeOpResult;
    const proposeBuild = canonicalizeProposeBuild(proposeBuildRes);
    if (!proposeBuildRes.ok || !proposeBuildRes.proposal) throw new Error("unreachable");
    const exportedProposal = proposeBuildRes.proposal;

    // Verify zero disk and branch writes after build mode
    if (mode === "disk-path") {
      expect(readFileSync(join(rootDir, "policy.lisp"), "utf8")).toBe(basePolicy);
      expect(readFileSync(join(rootDir, "observe.lisp"), "utf8")).toBe(observeSource);
    }
    const snapAfterBuild = await callMcpTool(client, "get_snapshot", { branch: "main" });
    expect(snapAfterBuild.isError).toBe(false);
    expect((snapAfterBuild.data.snapshot as { hash: string }).hash).toBe(headHashBefore);

    // 3. Validate mode: succeeds against matching live base & candidate
    const validateOkCall = await callMcpTool(client, "semantic_propose", {
      base: baseRev,
      candidate: revA,
      validateProposal: exportedProposal,
    });
    expect(validateOkCall.isError).toBe(false);
    expect(validateOkCall.data.truncated).toBe(false);
    const proposeValidateOk = canonicalizeProposeValidateOk(
      validateOkCall.data as unknown as SemanticProposeOpResult,
    );

    // 4. Validate mode: rejects stale proposal against altered base
    const alteredBaseCall = await callMcpTool(client, "semantic_pin", {
      entryModuleId: "observe.lisp",
      modules: [
        { sourceId: "policy.lisp", source: `${basePolicy}\n;; base moved forward\n` },
        { sourceId: "observe.lisp", source: observeSource },
      ],
      label: "base-altered",
    });
    expect(alteredBaseCall.isError).toBe(false);
    const alteredBaseRes = alteredBaseCall.data as unknown as SemanticPinResult;
    if (!alteredBaseRes.ok) throw new Error(alteredBaseRes.message);

    const validateStaleCall = await callMcpTool(client, "semantic_propose", {
      base: alteredBaseRes.revision,
      candidate: revA,
      validateProposal: exportedProposal,
    });
    expect(validateStaleCall.isError).toBe(true);
    const proposeValidateStale = canonicalizeProposeFailure(
      validateStaleCall.data as unknown as SemanticProposeOpResult,
    );

    // 5. Reject silent policy-test.lisp rewrite (both build mode and validateProposal mode)
    const pinTestsCall = await callMcpTool(client, "semantic_pin", {
      entryModuleId: "observe.lisp",
      modules: [
        { sourceId: "policy.lisp", source: basePolicy },
        { sourceId: "observe.lisp", source: observeSource },
        { sourceId: "policy-test.lisp", source: POLICY_TEST_BASE },
      ],
      label: "base-with-tests",
    });
    expect(pinTestsCall.isError).toBe(false);
    const pinTestsRes = pinTestsCall.data as unknown as SemanticPinResult;
    if (!pinTestsRes.ok) throw new Error(pinTestsRes.message);

    const tryRewriteTestCall = await callMcpTool(client, "semantic_try", {
      base: pinTestsRes.revision,
      label: "cand-rewrite-test",
      edits: [
        { kind: "replace-source", moduleId: "policy.lisp", source: candidateAPolicy },
        { kind: "replace-source", moduleId: "policy-test.lisp", source: POLICY_TEST_REWRITTEN },
      ],
    });
    expect(tryRewriteTestCall.isError).toBe(false);
    const tryRewriteTestRes = tryRewriteTestCall.data as unknown as SemanticTryResult;
    if (!tryRewriteTestRes.ok) throw new Error(tryRewriteTestRes.message);

    const cmpTestsCall = await callMcpTool(client, "semantic_compare", {
      left: pinTestsRes.revision,
      right: tryRewriteTestRes.revision,
      observation: EXPENSE_OBSERVATION,
      cases: fullCases,
    });
    expect(cmpTestsCall.isError).toBe(false);
    const cmpTestsRes = cmpTestsCall.data as unknown as SemanticCompareOpResult;
    if (!cmpTestsRes.ok) throw new Error(cmpTestsRes.message);

    const buildSilentReqCall = await callMcpTool(client, "semantic_propose", {
      base: pinTestsRes.revision,
      candidate: tryRewriteTestRes.revision,
      observation: EXPENSE_OBSERVATION,
      comparison: cmpTestsRes.report,
      cases: fullCases,
    });
    expect(buildSilentReqCall.isError).toBe(true);
    const proposeBuildSilentReqRewrite = canonicalizeProposeFailure(
      buildSilentReqCall.data as unknown as SemanticProposeOpResult,
    );

    const validateSilentReqCall = await callMcpTool(client, "semantic_propose", {
      base: baseRev,
      candidate: revA,
      validateProposal: injectSilentPolicyTestEdit(exportedProposal),
    });
    expect(validateSilentReqCall.isError).toBe(true);
    const proposeValidateSilentReqRewrite = canonicalizeProposeFailure(
      validateSilentReqCall.data as unknown as SemanticProposeOpResult,
    );

    // Final zero disk/branch writes verification
    if (mode === "disk-path") {
      expect(readFileSync(join(rootDir, "policy.lisp"), "utf8")).toBe(basePolicy);
      expect(readFileSync(join(rootDir, "observe.lisp"), "utf8")).toBe(observeSource);
    }
    const snapAfterAll = await callMcpTool(client, "get_snapshot", { branch: "main" });
    expect(snapAfterAll.isError).toBe(false);
    expect((snapAfterAll.data.snapshot as { hash: string }).hash).toBe(headHashBefore);

    return {
      fixedCompareChanged: fixedCmpRes.report.changed,
      distinguish,
      proposeBuild,
      proposeValidateOk,
      proposeValidateStale,
      proposeBuildSilentReqRewrite,
      proposeValidateSilentReqRewrite,
    };
  } finally {
    await Promise.allSettled([client.close(), srv.close()]);
    rmSync(rootDir, { recursive: true, force: true });
  }
}

async function runViaRepl(
  basePolicy: string,
  candidateAPolicy: string,
  candidateBPolicy: string,
  observeSource: string,
  withheldCases: readonly unknown[],
  fullCases: readonly unknown[],
): Promise<G4aTransportCapture> {
  const repl = createRepl(new JsonAbi());

  const pinOut = await repl.call({
    input: `:pin --json --as base ${JSON.stringify({
      entryModuleId: "observe.lisp",
      modules: [
        { sourceId: "policy.lisp", source: basePolicy },
        { sourceId: "observe.lisp", source: observeSource },
      ],
    })}`,
  });
  expect(pinOut.result.ok).toBe(true);

  const tryAOut = await repl.call({
    input: `:try --json --as cand-a ${JSON.stringify({
      base: "base",
      label: "candidate-a",
      edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candidateAPolicy }],
    })}`,
  });
  expect(tryAOut.result.ok).toBe(true);

  const tryBOut = await repl.call({
    input: `:try --json --as cand-b ${JSON.stringify({
      base: "base",
      label: "candidate-b",
      edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candidateBPolicy }],
    })}`,
  });
  expect(tryBOut.result.ok).toBe(true);

  // 1. Fixed-corpus compare omitting 10000 sees 0 changes; :distinguish --json discovers meals:10000
  const fixedCmpOut = await repl.call({
    input: `:compare --json cand-a cand-b observe.lisp#observe-alice-sample ${JSON.stringify(withheldCases)}`,
  });
  expect(fixedCmpOut.result.ok).toBe(true);
  const fixedCmpRes = JSON.parse(fixedCmpOut.text) as SemanticCompareOpResult;
  if (!fixedCmpRes.ok) throw new Error(fixedCmpRes.message);

  const distOut = await repl.call({
    input: `:distinguish --json ${JSON.stringify({
      left: "cand-a",
      right: "cand-b",
      observation: "observe.lisp#observe-alice-sample",
      argDomains: EXPENSE_ARG_DOMAINS,
      seedCases: withheldCases,
    })}`,
  });
  expect(distOut.result.ok).toBe(true);
  const distRes = JSON.parse(distOut.text) as SemanticDistinguishOpResult;
  const distinguish = canonicalizeDistinguish(distRes);

  // 2. Compare base -> candidate-a on full 32-case corpus, then build review proposal
  const baseToACmpOut = await repl.call({
    input: `:compare --json base cand-a observe.lisp#observe-alice-sample ${JSON.stringify(fullCases)}`,
  });
  expect(baseToACmpOut.result.ok).toBe(true);
  const baseToACmpRes = JSON.parse(baseToACmpOut.text) as SemanticCompareOpResult;
  if (!baseToACmpRes.ok) throw new Error(baseToACmpRes.message);

  const proposeBuildOut = await repl.call({
    input: `:propose --json ${JSON.stringify({
      base: "base",
      candidate: "cand-a",
      observation: "observe.lisp#observe-alice-sample",
      comparison: baseToACmpRes.report,
      cases: fullCases,
      distinguishingCaseId: "meals:10000",
      ownerQuestion: OWNER_QUESTION,
      ownerAnswer: OWNER_ANSWER,
    })}`,
  });
  expect(proposeBuildOut.result.ok).toBe(true);
  const proposeBuildRes = JSON.parse(proposeBuildOut.text) as SemanticProposeOpResult;
  const proposeBuild = canonicalizeProposeBuild(proposeBuildRes);
  if (!proposeBuildRes.ok || !proposeBuildRes.proposal) throw new Error("unreachable");
  const exportedProposal = proposeBuildRes.proposal;

  // 3. Validate mode: succeeds against matching live base & candidate
  const validateOkOut = await repl.call({
    input: `:propose --json ${JSON.stringify({
      base: "base",
      candidate: "cand-a",
      validateProposal: exportedProposal,
    })}`,
  });
  expect(validateOkOut.result.ok).toBe(true);
  const validateOkRes = JSON.parse(validateOkOut.text) as SemanticProposeOpResult;
  const proposeValidateOk = canonicalizeProposeValidateOk(validateOkRes);

  // 4. Validate mode: rejects stale proposal against altered base
  const alteredBaseOut = await repl.call({
    input: `:pin --json --as base-altered ${JSON.stringify({
      entryModuleId: "observe.lisp",
      modules: [
        { sourceId: "policy.lisp", source: `${basePolicy}\n;; base moved forward\n` },
        { sourceId: "observe.lisp", source: observeSource },
      ],
    })}`,
  });
  expect(alteredBaseOut.result.ok).toBe(true);

  const validateStaleOut = await repl.call({
    input: `:propose --json ${JSON.stringify({
      base: "base-altered",
      candidate: "cand-a",
      validateProposal: exportedProposal,
    })}`,
  });
  expect(validateStaleOut.result.ok).toBe(false);
  const validateStaleRes = JSON.parse(validateStaleOut.text) as SemanticProposeOpResult;
  const proposeValidateStale = canonicalizeProposeFailure(validateStaleRes);

  // 5. Reject silent policy-test.lisp rewrite (both build mode and validateProposal mode)
  const pinTestsOut = await repl.call({
    input: `:pin --json --as base-tests ${JSON.stringify({
      entryModuleId: "observe.lisp",
      modules: [
        { sourceId: "policy.lisp", source: basePolicy },
        { sourceId: "observe.lisp", source: observeSource },
        { sourceId: "policy-test.lisp", source: POLICY_TEST_BASE },
      ],
    })}`,
  });
  expect(pinTestsOut.result.ok).toBe(true);

  const tryRewriteTestOut = await repl.call({
    input: `:try --json --as cand-tests ${JSON.stringify({
      base: "base-tests",
      label: "cand-rewrite-test",
      edits: [
        { kind: "replace-source", moduleId: "policy.lisp", source: candidateAPolicy },
        { kind: "replace-source", moduleId: "policy-test.lisp", source: POLICY_TEST_REWRITTEN },
      ],
    })}`,
  });
  expect(tryRewriteTestOut.result.ok).toBe(true);

  const cmpTestsOut = await repl.call({
    input: `:compare --json base-tests cand-tests observe.lisp#observe-alice-sample ${JSON.stringify(fullCases)}`,
  });
  expect(cmpTestsOut.result.ok).toBe(true);
  const cmpTestsRes = JSON.parse(cmpTestsOut.text) as SemanticCompareOpResult;
  if (!cmpTestsRes.ok) throw new Error(cmpTestsRes.message);

  const buildSilentReqOut = await repl.call({
    input: `:propose --json ${JSON.stringify({
      base: "base-tests",
      candidate: "cand-tests",
      observation: "observe.lisp#observe-alice-sample",
      comparison: cmpTestsRes.report,
      cases: fullCases,
    })}`,
  });
  expect(buildSilentReqOut.result.ok).toBe(false);
  const buildSilentReqRes = JSON.parse(buildSilentReqOut.text) as SemanticProposeOpResult;
  const proposeBuildSilentReqRewrite = canonicalizeProposeFailure(buildSilentReqRes);

  const validateSilentReqOut = await repl.call({
    input: `:propose --json ${JSON.stringify({
      base: "base",
      candidate: "cand-a",
      validateProposal: injectSilentPolicyTestEdit(exportedProposal),
    })}`,
  });
  expect(validateSilentReqOut.result.ok).toBe(false);
  const validateSilentReqRes = JSON.parse(validateSilentReqOut.text) as SemanticProposeOpResult;
  const proposeValidateSilentReqRewrite = canonicalizeProposeFailure(validateSilentReqRes);

  // Confirm live REPL environment was never polluted by pinned/candidate/proposed modules (zero writes)
  const unboundCheck = await repl.call({ input: "required-approvals" });
  expect(unboundCheck.result.ok).toBe(false);
  const freshEval = await repl.call({ input: "(+ 20 22)" });
  expect(freshEval.result.ok).toBe(true);
  expect(freshEval.result.printed).toBe("42");

  return {
    fixedCompareChanged: fixedCmpRes.report.changed,
    distinguish,
    proposeBuild,
    proposeValidateOk,
    proposeValidateStale,
    proposeBuildSilentReqRewrite,
    proposeValidateSilentReqRewrite,
  };
}

describe("Gate G4a: Cross-transport canonical payload parity (SDK vs MCP vs REPL)", () => {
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

    const [sdk, mcpInMemory, mcpDiskPath, repl] = await Promise.all([
      runViaSdk(basePolicy, candidateAPolicy, candidateBPolicy, observeSource, withheldCases, fullCases),
      runViaMcp(basePolicy, candidateAPolicy, candidateBPolicy, observeSource, withheldCases, fullCases, "in-memory"),
      runViaMcp(basePolicy, candidateAPolicy, candidateBPolicy, observeSource, withheldCases, fullCases, "disk-path"),
      runViaRepl(basePolicy, candidateAPolicy, candidateBPolicy, observeSource, withheldCases, fullCases),
    ]);

    // 1. Exact canonical parity across all 4 runs (SDK, MCP in-memory, MCP disk-path, REPL --json)
    expect(mcpInMemory).toEqual(sdk);
    expect(mcpDiskPath).toEqual(sdk);
    expect(repl).toEqual(sdk);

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
