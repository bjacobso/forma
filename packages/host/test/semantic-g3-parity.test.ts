import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
import { TsLanguageHost } from "../src/ts-host.js";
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

async function runViaSdk(
  basePolicy: string,
  candidateAPolicy: string,
  candidateBPolicy: string,
  observeSource: string,
  cases: readonly { readonly id: string; readonly args: readonly { readonly kind: "int"; readonly value: number }[] | readonly unknown[] }[],
): Promise<TransportExperimentCapture> {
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
        cases: cases as never,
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
  cases: readonly unknown[],
  mode: "in-memory" | "disk-path",
): Promise<TransportExperimentCapture> {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "forma-g3-mcp-")));
  if (mode === "disk-path") {
    writeFileSync(join(rootDir, "policy.lisp"), basePolicy, "utf8");
    writeFileSync(join(rootDir, "observe.lisp"), observeSource, "utf8");
  }

  const abi = new JsonAbi();
  const srv = await createMcpServer(abi, { root: rootDir });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "forma-g3-parity", version: "1.0.0" });
  await Promise.all([srv.server.connect(serverTransport), client.connect(clientTransport)]);

  try {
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
    const pin = canonicalizePin(pinRes);
    if (!pinRes.ok) throw new Error("unreachable");
    const baseRev = pinRes.revision;

    const inspectCall = await callMcpTool(client, "semantic_inspect", {
      revision: baseRev,
      target: "required-approvals",
    });
    expect(inspectCall.isError).toBe(false);
    const inspect = canonicalizeInspect(inspectCall.data as unknown as SemanticInspectResult);

    const tryACall = await callMcpTool(client, "semantic_try", {
      base: baseRev,
      label: "candidate-a",
      edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candidateAPolicy }],
    });
    expect(tryACall.isError).toBe(false);
    const tryARes = tryACall.data as unknown as SemanticTryResult;
    const tryA = canonicalizeTry(tryARes);
    if (!tryARes.ok) throw new Error("unreachable");

    const tryBCall = await callMcpTool(client, "semantic_try", {
      base: baseRev,
      label: "candidate-b",
      edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candidateBPolicy }],
    });
    expect(tryBCall.isError).toBe(false);
    const tryBRes = tryBCall.data as unknown as SemanticTryResult;
    const tryB = canonicalizeTry(tryBRes);
    if (!tryBRes.ok) throw new Error("unreachable");

    const handles: Record<ExpenseRevisionId, SemanticRevisionHandle> = {
      base: baseRev,
      "candidate-a": tryARes.revision,
      "candidate-b": tryBRes.revision,
    };

    const comparisons: Record<string, CanonicalCompareReport> = {};
    for (const pair of EXPENSE_PAIR_EXPECTATIONS) {
      const cmpCall = await callMcpTool(client, "semantic_compare", {
        left: handles[pair.left],
        right: handles[pair.right],
        observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
        cases,
      });
      expect(cmpCall.isError).toBe(false);
      comparisons[pair.pair] = canonicalizeCompare(
        cmpCall.data as unknown as SemanticCompareOpResult,
      );
    }

    const discardACall = await callMcpTool(client, "semantic_discard", {
      revision: handles["candidate-a"],
    });
    expect(discardACall.isError).toBe(false);
    const discardA = canonicalizeDiscard(discardACall.data as unknown as SemanticDiscardResult);

    const postDiscardCall = await callMcpTool(client, "semantic_inspect", {
      revision: handles["candidate-a"],
      target: "required-approvals",
    });
    expect(postDiscardCall.isError).toBe(true);
    const postDiscardErrorCode = String(postDiscardCall.data.code ?? "");

    return {
      pin,
      inspect,
      tryA,
      tryB,
      comparisons,
      discardA,
      postDiscardErrorCode,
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
  cases: readonly unknown[],
): Promise<TransportExperimentCapture> {
  const repl = createRepl(new JsonAbi());

  const pinJsonArg = JSON.stringify({
    entryModuleId: "observe.lisp",
    modules: [
      { sourceId: "policy.lisp", source: basePolicy },
      { sourceId: "observe.lisp", source: observeSource },
    ],
  });
  const pinOut = await repl.call({ input: `:pin --json --as base ${pinJsonArg}` });
  expect(pinOut.result.ok).toBe(true);
  const pinRes = JSON.parse(pinOut.text) as SemanticPinResult;
  const pin = canonicalizePin(pinRes);

  const inspectOut = await repl.call({ input: ":inspect --json base required-approvals" });
  expect(inspectOut.result.ok).toBe(true);
  const inspectRes = JSON.parse(inspectOut.text) as SemanticInspectResult;
  const inspect = canonicalizeInspect(inspectRes);

  const tryAOut = await repl.call({
    input: `:try --json --as cand-a ${JSON.stringify({
      base: "base",
      label: "candidate-a",
      edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candidateAPolicy }],
    })}`,
  });
  expect(tryAOut.result.ok).toBe(true);
  const tryARes = JSON.parse(tryAOut.text) as SemanticTryResult;
  const tryA = canonicalizeTry(tryARes);

  const tryBOut = await repl.call({
    input: `:try --json --as cand-b ${JSON.stringify({
      base: "base",
      label: "candidate-b",
      edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candidateBPolicy }],
    })}`,
  });
  expect(tryBOut.result.ok).toBe(true);
  const tryBRes = JSON.parse(tryBOut.text) as SemanticTryResult;
  const tryB = canonicalizeTry(tryBRes);

  const aliases: Record<ExpenseRevisionId, string> = {
    base: "base",
    "candidate-a": "cand-a",
    "candidate-b": "cand-b",
  };
  const casesJson = JSON.stringify(cases);

  const comparisons: Record<string, CanonicalCompareReport> = {};
  for (const pair of EXPENSE_PAIR_EXPECTATIONS) {
    const cmpOut = await repl.call({
      input: `:compare --json ${aliases[pair.left]} ${aliases[pair.right]} observe.lisp#observe-alice-sample ${casesJson}`,
    });
    expect(cmpOut.result.ok).toBe(true);
    const cmpRes = JSON.parse(cmpOut.text) as SemanticCompareOpResult;
    comparisons[pair.pair] = canonicalizeCompare(cmpRes);
  }

  const discardAOut = await repl.call({ input: ":discard --json cand-a" });
  expect(discardAOut.result.ok).toBe(true);
  const discardARes = JSON.parse(discardAOut.text) as SemanticDiscardResult;
  const discardA = canonicalizeDiscard(discardARes);

  const postDiscardOut = await repl.call({ input: ":inspect --json cand-a required-approvals" });
  expect(postDiscardOut.result.ok).toBe(false);
  const postDiscardRes = JSON.parse(postDiscardOut.text) as { ok: false; code: string };

  return {
    pin,
    inspect,
    tryA,
    tryB,
    comparisons,
    discardA,
    postDiscardErrorCode: postDiscardRes.code,
  };
}

describe("Gate G3: Cross-transport canonical payload parity (SDK vs MCP vs REPL)", () => {
  test("exact canonical payload parity across SDK, MCP (in-memory & disk-path), and REPL --json on the 32-case expense-rules experiment", async () => {
    const basePolicy = loadExpenseBasePolicySource();
    const candidateAPolicy = buildExpenseCandidateASource(basePolicy);
    const candidateBPolicy = buildExpenseCandidateBSource(basePolicy);
    const observeSource = loadExpenseWrapperSource();
    const cases = createExpenseCases().map((c) => ({ id: c.id, args: c.args }));

    const [sdk, mcpInMemory, mcpDiskPath, repl] = await Promise.all([
      runViaSdk(basePolicy, candidateAPolicy, candidateBPolicy, observeSource, cases),
      runViaMcp(basePolicy, candidateAPolicy, candidateBPolicy, observeSource, cases, "in-memory"),
      runViaMcp(basePolicy, candidateAPolicy, candidateBPolicy, observeSource, cases, "disk-path"),
      runViaRepl(basePolicy, candidateAPolicy, candidateBPolicy, observeSource, cases),
    ]);

    // 1. Exact canonical parity across all 4 runs (SDK, MCP in-memory, MCP disk-path, REPL --json)
    expect(mcpInMemory).toEqual(sdk);
    expect(mcpDiskPath).toEqual(sdk);
    expect(repl).toEqual(sdk);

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
  }, 60_000);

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
