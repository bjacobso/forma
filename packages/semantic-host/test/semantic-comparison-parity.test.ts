import { describe, expect, test } from "vitest";
import { acrossTransports } from "./semantic-fixtures/transports.js";
import { SemanticJsonAbi as JsonAbi } from "../src/json-abi.js";
import { createSemanticRepl as createRepl } from "../src/repl.js";
import type {
  SemanticCompareReport,
  SemanticRevisionHandle,
} from "@forma-language/semantic";
import type {
  SemanticCompareOpResult,
  SemanticDiscardResult,
  SemanticInspectResult,
  SemanticPinResult,
  SemanticTryResult,
} from "../src/types.js";
import {
  EXPENSE_PAIR_EXPECTATIONS,
  buildExpenseCandidateASource,
  buildExpenseCandidateBSource,
  createExpenseCases,
  loadExpenseBasePolicySource,
  loadExpenseWrapperSource,
  type ExpenseRevisionId,
} from "./semantic-fixtures/expense-oracle.js";

interface CanonicalRevisionIdentity {
  readonly graphDigest: string;
  readonly profileDigest: string;
}

interface CanonicalPinPayload {
  readonly ok: true;
  readonly revision: CanonicalRevisionIdentity;
  readonly entryModuleId: string;
  readonly moduleIds: readonly string[];
  readonly diagnostics: readonly unknown[];
}

interface CanonicalInspectPayload {
  readonly ok: true;
  readonly revision: CanonicalRevisionIdentity;
  readonly definitions: readonly unknown[];
  readonly truncated: boolean;
  readonly diagnostics: readonly unknown[];
}

interface CanonicalTryPayload {
  readonly ok: true;
  readonly base: CanonicalRevisionIdentity;
  readonly revision: CanonicalRevisionIdentity;
  readonly modifiedModuleIds: readonly string[];
  readonly diagnostics: readonly unknown[];
}

interface CanonicalCompareReport
  extends Omit<SemanticCompareReport, "left" | "right"> {
  readonly left: CanonicalRevisionIdentity;
  readonly right: CanonicalRevisionIdentity;
}

interface CanonicalDiscardPayload {
  readonly ok: true;
  readonly discarded: boolean;
  readonly diagnostics: readonly unknown[];
}

interface TransportExperimentCapture {
  readonly pin: CanonicalPinPayload;
  readonly inspect: CanonicalInspectPayload;
  readonly tryA: CanonicalTryPayload;
  readonly tryB: CanonicalTryPayload;
  readonly comparisons: Readonly<Record<string, CanonicalCompareReport>>;
  readonly discardA: CanonicalDiscardPayload;
  readonly postDiscardErrorCode: string;
}

function stripHandleId(handle: SemanticRevisionHandle): CanonicalRevisionIdentity {
  return {
    graphDigest: handle.graphDigest,
    profileDigest: handle.profileDigest,
  };
}

function canonicalizePin(result: SemanticPinResult): CanonicalPinPayload {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`Expected ok pin result, got ${result.code}: ${result.message}`);
  return {
    ok: true,
    revision: stripHandleId(result.revision),
    entryModuleId: result.entryModuleId,
    moduleIds: result.moduleIds,
    diagnostics: result.diagnostics,
  };
}

function canonicalizeInspect(result: SemanticInspectResult): CanonicalInspectPayload {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`Expected ok inspect result, got ${result.code}: ${result.message}`);
  return {
    ok: true,
    revision: stripHandleId(result.revision),
    definitions: result.definitions,
    truncated: result.truncated,
    diagnostics: result.diagnostics,
  };
}

function canonicalizeTry(result: SemanticTryResult): CanonicalTryPayload {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`Expected ok try result, got ${result.code}: ${result.message}`);
  return {
    ok: true,
    base: stripHandleId(result.base),
    revision: stripHandleId(result.revision),
    modifiedModuleIds: result.modifiedModuleIds,
    diagnostics: result.diagnostics,
  };
}

function canonicalizeCompare(result: SemanticCompareOpResult): CanonicalCompareReport {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`Expected ok compare result, got ${result.code}: ${result.message}`);
  const { left, right, ...rest } = result.report;
  return {
    ...rest,
    left: stripHandleId(left),
    right: stripHandleId(right),
  };
}

function canonicalizeDiscard(result: SemanticDiscardResult): CanonicalDiscardPayload {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`Expected ok discard result, got ${result.code}: ${result.message}`);
  return {
    ok: true,
    discarded: result.discarded,
    diagnostics: result.diagnostics,
  };
}

describe("comparison parity across SDK, JSON ABI, MCP and REPL", () => {
  test("exact canonical payload parity across SDK, MCP (in-memory & disk-path), and REPL --json on the 32-case expense-rules experiment", async () => {
    const basePolicy = loadExpenseBasePolicySource();
    const candidateAPolicy = buildExpenseCandidateASource(basePolicy);
    const candidateBPolicy = buildExpenseCandidateBSource(basePolicy);
    const observeSource = loadExpenseWrapperSource();
    const cases = createExpenseCases().map((c) => ({ id: c.id, args: c.args }));

    const [sdk, mcpInMemory, , repl] = await acrossTransports(async (host, sessionId): Promise<TransportExperimentCapture> => {
      const pinRes = await host.semanticPin({
        sessionId,
        entryModuleId: "observe.lisp",
        modules: [
          { sourceId: "policy.lisp", source: basePolicy },
          { sourceId: "observe.lisp", source: observeSource },
        ],
        label: "base",
      });
      const pin = canonicalizePin(pinRes);
      if (!pinRes.ok) throw new Error("unreachable");
      const baseRev = pinRes.revision;

      const inspectRes = await host.semanticInspect({
        sessionId,
        revision: baseRev,
        target: "required-approvals",
      });
      const inspect = canonicalizeInspect(inspectRes);

      const tryARes = await host.semanticTry({
        sessionId,
        base: baseRev,
        label: "candidate-a",
        edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candidateAPolicy }],
      });
      const tryA = canonicalizeTry(tryARes);
      if (!tryARes.ok) throw new Error("unreachable");

      const tryBRes = await host.semanticTry({
        sessionId,
        base: baseRev,
        label: "candidate-b",
        edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candidateBPolicy }],
      });
      const tryB = canonicalizeTry(tryBRes);
      if (!tryBRes.ok) throw new Error("unreachable");

      const handles: Record<ExpenseRevisionId, SemanticRevisionHandle> = {
        base: baseRev,
        "candidate-a": tryARes.revision,
        "candidate-b": tryBRes.revision,
      };

      const comparisons: Record<string, CanonicalCompareReport> = {};
      for (const pair of EXPENSE_PAIR_EXPECTATIONS) {
        const cmpRes = await host.semanticCompare({
          sessionId,
          left: handles[pair.left],
          right: handles[pair.right],
          observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
          cases: cases,
        });
        comparisons[pair.pair] = canonicalizeCompare(cmpRes);
      }

      const discardARes = await host.semanticDiscard({
        sessionId,
        revision: handles["candidate-a"],
      });
      const discardA = canonicalizeDiscard(discardARes);

      const postDiscard = await host.semanticInspect({
        sessionId,
        revision: handles["candidate-a"],
        target: "required-approvals",
      });
      expect(postDiscard.ok).toBe(false);
      const postDiscardErrorCode = !postDiscard.ok ? postDiscard.code : "";

      return {
        pin,
        inspect,
        tryA,
        tryB,
        comparisons,
        discardA,
        postDiscardErrorCode,
      };
    });

    // 2. Explicit field-level assertions on digests and 3 / 2 / 1 / 0 comparison outcomes
    expect(sdk.pin.revision.graphDigest).toMatch(/^graph:v1:[0-9a-f]{64}$/u);
    expect(sdk.pin.revision.profileDigest).toMatch(/^profile:v1:[0-9a-f]{64}$/u);
    expect(sdk.tryA.revision.graphDigest).not.toBe(sdk.pin.revision.graphDigest);
    expect(sdk.tryB.revision.graphDigest).not.toBe(sdk.pin.revision.graphDigest);
    expect(sdk.tryA.revision.graphDigest).not.toBe(sdk.tryB.revision.graphDigest);
    expect(sdk.postDiscardErrorCode).toBe("semantic/unknown-revision");

    for (const pair of EXPENSE_PAIR_EXPECTATIONS) {
      const sdkReport = sdk.comparisons[pair.pair]!;
      const mcpReport = mcpInMemory.comparisons[pair.pair]!;
      const replReport = repl.comparisons[pair.pair]!;

      // Explicit parity on every required Gate G3 canonical field
      for (const report of [sdkReport, mcpReport, replReport]) {
        expect(report.comparisonDigest).toMatch(/^cmp:v1:[0-9a-f]{64}$/u);
        expect(report.status).toBe("complete");
        expect(report.total).toBe(32);
        expect(report.changed).toBe(pair.expectedChangedCount);
        expect(report.equal).toBe(32 - pair.expectedChangedCount);
        expect(report.unavailable).toBe(0);
        expect(report.truncated).toBe(false);
        expect(report.witnesses.map((w) => w.caseId)).toEqual(pair.expectedChangedCaseIds);
      }

      expect(mcpReport.comparisonDigest).toBe(sdkReport.comparisonDigest);
      expect(replReport.comparisonDigest).toBe(sdkReport.comparisonDigest);
      expect(mcpReport.left).toEqual(sdkReport.left);
      expect(replReport.left).toEqual(sdkReport.left);
      expect(mcpReport.right).toEqual(sdkReport.right);
      expect(replReport.right).toEqual(sdkReport.right);
      expect(mcpReport.witnesses).toEqual(sdkReport.witnesses);
      expect(replReport.witnesses).toEqual(sdkReport.witnesses);
    }
  }, 180_000);

  test("fresh REPL session discovers :pin, :inspect, :try, :compare, :discard from :help alone", async () => {
    const repl = createRepl(new JsonAbi());
    const help = await repl.call({ input: ":help" });
    expect(help.result.ok).toBe(true);

    const requiredCommands = [":pin", ":inspect", ":try", ":compare", ":discard"] as const;
    for (const cmd of requiredCommands) {
      expect(help.text, `:help must advertise ${cmd}`).toContain(cmd);
    }
    expect(help.text).toContain("--json");
  });
});
