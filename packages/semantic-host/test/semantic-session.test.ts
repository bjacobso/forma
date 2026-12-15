import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SemanticJsonAbi as JsonAbi } from "../src/json-abi.js";
import { SemanticHost as TsLanguageHost } from "../src/ts-host.js";
import type {
  SemanticCompareOpResult,
  SemanticCompareReport,
  SemanticDiscardResult,
  SemanticDistinguishOpResult,
  SemanticInspectResult,
  SemanticPinResult,
  SemanticProposeOpResult,
  SemanticReviewProposal,
  SemanticRevisionHandle,
  SemanticTryResult,
} from "../src/index.js";
import {
  EXPENSE_CATEGORIES,
  EXPENSE_EXPECTED_ROWS,
  EXPENSE_PAIR_EXPECTATIONS,
  createExpenseCases,
  createExpenseCasesWithout,
  loadExpenseGraph,
} from "./semantic-fixtures/expense-oracle.js";
import {
  decodeSemanticExpenseObservation,
  snapshotDirectoryDigests,
} from "./semantic-negative/helpers.js";

const EXPENSE_TRIAL_DIR = resolve(import.meta.dirname, "../../../trials/expense-rules");

const send = (abi: JsonAbi, payload: unknown) =>
  abi.handleJson(JSON.stringify(payload));

describe("TsLanguageHost wiring, session teardown, isolation, and JsonAbi round-trip", () => {
  it("uses private comparison outcomes and clears them on reset", async () => {
    const host = new TsLanguageHost();
    const { sessionId } = await host.openSession({});
    const pin = async (value: number) => {
      const result = await host.semanticPin({
        sessionId, entryModuleId: "m.lisp",
        modules: [{ sourceId: "m.lisp", source: `(export f) (: f (-> Int Int)) (define f [x] (+ x ${value}))` }],
      });
      if (!result.ok) throw new Error(result.message);
      return result.revision;
    };
    try {
      const base = await pin(1);
      const candidate = await pin(2);
      const observation = { moduleId: "m.lisp", exportName: "f" };
      const cases = [{ id: "zero", args: [{ kind: "int" as const, value: 0 }] }];
      const result = await host.semanticCompare({ sessionId, left: base, right: candidate, observation, cases });
      if (!result.ok) throw new Error(result.message);
      const evidence = result.report.comparisonDigest;
      const request = { sessionId, base, candidate, evidence };
      Object.assign(result.report, { changed: 0, equal: 1, witnesses: [] });
      cases[0]!.args[0]!.value = 99;
      expect(await host.semanticPropose({ ...request, comparison: result.report }))
        .toMatchObject({ ok: false, code: "semantic/mismatched-evidence" });
      expect(await host.semanticPropose({ ...request, cases }))
        .toMatchObject({ ok: false, code: "semantic/mismatched-evidence" });
      const exported = await host.semanticPropose({ ...request, distinguishingCaseId: "zero" });
      expect(exported).toMatchObject({
        ok: true, proposal: {
          comparisonSummary: { changed: 1, equal: 0 },
          distinguishingWitness: { args: [{ kind: "int", value: 0 }] },
        },
      });
      if (!exported.ok) throw new Error(exported.message);
      expect(await host.semanticPropose({ ...request, validateProposal: exported.proposal, comparison: result.report }))
        .toMatchObject({ ok: false, code: "semantic/mismatched-evidence" });
      await host.resetSession({ sessionId });
      expect(await host.semanticPropose({ sessionId, base: await pin(1), candidate: await pin(2), evidence }))
        .toMatchObject({ ok: false, code: "semantic/mismatched-evidence" });
    } finally {
      await host.closeSession({ sessionId });
    }
  });

  it("round-trips openSession -> semantic_pin -> semantic_inspect -> semantic_try (A & B) -> semantic_compare (3/2/1/0) -> semantic_discard -> post-discard unknown-revision", async () => {
    const beforeDisk = snapshotDirectoryDigests(EXPENSE_TRIAL_DIR);

    const abi = new JsonAbi();
    const opened = await send(abi, { op: "openSession" });
    expect(opened.ok).toBe(true);
    const { sessionId } = opened.value as { sessionId: string };

    // Load base expense-rules sources into the session, plus a live session binding to verify invariance.
    const baseGraph = loadExpenseGraph("base");
    const loaded = await send(abi, {
      op: "loadSourceBundle",
      sessionId,
      sources: baseGraph.map((m) => ({
        sourceId: m.sourceId,
        source: m.source,
        kind: m.kind,
      })),
    });
    expect(loaded.ok).toBe(true);

    const liveEvalBefore = await send(abi, {
      op: "replSubmit",
      sessionId,
      source: "(define live-sentinel 42)",
    });
    expect(liveEvalBefore.ok).toBe(true);

    // Record branch head before preview operations.
    const branchesBefore = await send(abi, { op: "listBranches", sessionId });
    expect(branchesBefore.ok).toBe(true);
    const initialBranchHead = (
      branchesBefore.value as { branches: { name: string; head: string }[] }
    ).branches[0]!.head;

    // 1. semantic_pin
    const pinRes = await send(abi, {
      op: "semantic_pin",
      sessionId,
      entryModuleId: "observe.lisp",
      label: "expense-base",
    });
    expect(pinRes.ok).toBe(true);
    const pinned = pinRes.value as Extract<SemanticPinResult, { ok: true }>;
    expect(pinned.ok).toBe(true);
    expect(pinned.entryModuleId).toBe("observe.lisp");
    expect(pinned.moduleIds).toEqual(expect.arrayContaining(["observe.lisp", "policy.lisp"]));
    const baseHandle: SemanticRevisionHandle = pinned.revision;

    // 2. semantic_inspect
    const inspectRes = await send(abi, {
      op: "semantic_inspect",
      sessionId,
      revision: baseHandle,
      target: "required-approvals",
    });
    expect(inspectRes.ok).toBe(true);
    const inspected = inspectRes.value as Extract<SemanticInspectResult, { ok: true }>;
    expect(inspected.ok).toBe(true);
    expect(inspected.revision).toEqual(baseHandle);
    expect(inspected.definitions.length).toBeGreaterThanOrEqual(1);
    const reqApprovals = inspected.definitions.find(
      (d) => d.qualifiedName === "policy.lisp#required-approvals",
    );
    expect(reqApprovals).toBeDefined();
    expect(reqApprovals!.evidence.status).toBe("unavailable");

    // 3. semantic_try for Candidate A and Candidate B on trials/expense-rules
    const candAPolicy = loadExpenseGraph("candidate-a").find((m) => m.sourceId === "policy.lisp")!.source;
    const tryARes = await send(abi, {
      op: "semantic_try",
      sessionId,
      base: baseHandle,
      label: "candidate-a",
      edits: [
        {
          kind: "replace-source",
          moduleId: "policy.lisp",
          source: candAPolicy,
        },
      ],
    });
    expect(tryARes.ok).toBe(true);
    const candA = tryARes.value as Extract<SemanticTryResult, { ok: true }>;
    expect(candA.ok).toBe(true);
    expect(candA.base).toEqual(baseHandle);
    expect(candA.modifiedModuleIds).toEqual(["policy.lisp"]);
    const handleA = candA.revision;

    const candBPolicy = loadExpenseGraph("candidate-b").find((m) => m.sourceId === "policy.lisp")!.source;
    const tryBRes = await send(abi, {
      op: "semantic_try",
      sessionId,
      base: baseHandle,
      label: "candidate-b",
      edits: [
        {
          kind: "replace-source",
          moduleId: "policy.lisp",
          source: candBPolicy,
        },
      ],
    });
    expect(tryBRes.ok).toBe(true);
    const candB = tryBRes.value as Extract<SemanticTryResult, { ok: true }>;
    expect(candB.ok).toBe(true);
    expect(candB.base).toEqual(baseHandle);
    expect(candB.modifiedModuleIds).toEqual(["policy.lisp"]);
    const handleB = candB.revision;

    // 4. semantic_compare across all 4 pairs (exact 3 / 2 / 1 / 0)
    const handles = {
      base: baseHandle,
      "candidate-a": handleA,
      "candidate-b": handleB,
    } as const;
    const cases = createExpenseCases().map((c) => ({ id: c.id, args: c.args }));

    for (const pair of EXPENSE_PAIR_EXPECTATIONS) {
      const cmpRes = await send(abi, {
        op: "semantic_compare",
        sessionId,
        left: handles[pair.left],
        right: handles[pair.right],
        observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
        cases,
      });
      expect(cmpRes.ok, `Expected ok compare for ${pair.pair}`).toBe(true);
      const cmpVal = cmpRes.value as Extract<SemanticCompareOpResult, { ok: true }>;
      const report: SemanticCompareReport = cmpVal.report;

      expect(report.status).toBe("complete");
      expect(report.total).toBe(32);
      expect(report.unavailable).toBe(0);
      expect(report.changed).toBe(pair.expectedChangedCount);
      expect(report.equal).toBe(32 - pair.expectedChangedCount);
      expect(report.witnesses.map((w) => w.caseId)).toEqual(pair.expectedChangedCaseIds);

      for (const witness of report.witnesses) {
        expect(witness.left.kind).toBe("value");
        expect(witness.right.kind).toBe("value");
        if (witness.left.kind === "value" && witness.right.kind === "value") {
          expect(decodeSemanticExpenseObservation(witness.left.value)).toEqual(
            EXPENSE_EXPECTED_ROWS[pair.left][witness.caseId],
          );
          expect(decodeSemanticExpenseObservation(witness.right.value)).toEqual(
            EXPENSE_EXPECTED_ROWS[pair.right][witness.caseId],
          );
        }
      }
    }

    // 5. Verify preview left branch heads, disk files, and live session state untouched
    const branchesAfter = await send(abi, { op: "listBranches", sessionId });
    expect(branchesAfter.ok).toBe(true);
    expect(
      (branchesAfter.value as { branches: { name: string; head: string }[] }).branches[0]!.head,
    ).toBe(initialBranchHead);

    const liveEvalAfter = await send(abi, {
      op: "evaluateInSession",
      sessionId,
      source: "live-sentinel",
    });
    expect(liveEvalAfter.ok).toBe(true);
    expect(liveEvalAfter.value).toMatchObject({
      status: "completed",
      result: { value: { kind: "int", value: 42 } },
    });

    const afterDisk = snapshotDirectoryDigests(EXPENSE_TRIAL_DIR);
    expect(afterDisk).toEqual(beforeDisk);

    // 6. semantic_discard + post-discard semantic_inspect fails closed
    const discardRes = await send(abi, {
      op: "semantic_discard",
      sessionId,
      revision: handleA,
    });
    expect(discardRes.ok).toBe(true);
    expect(discardRes.value as Extract<SemanticDiscardResult, { ok: true }>).toMatchObject({
      ok: true,
      revisionId: handleA.id,
      discarded: true,
    });

    const postDiscardInspect = await send(abi, {
      op: "semantic_inspect",
      sessionId,
      revision: handleA,
    });
    expect(postDiscardInspect.ok).toBe(false);
    expect(postDiscardInspect).toMatchObject({
      ok: false,
      value: { ok: false, code: "semantic/unknown-revision" },
      diagnostics: [{ code: "semantic/unknown-revision", severity: "error" }],
    });
  });

  it("mutating an imported helper on disk after pinning cannot alter a pinned comparison", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forma-g2-disk-"));
    try {
      const helperPath = join(dir, "helper.lisp");
      const entryPath = join(dir, "main.lisp");

      const originalHelper = "(export tax-rate)\n(define tax-rate [x] (+ x 5))\n";
      const entrySource = '(import "./helper.lisp" [tax-rate])\n(export total)\n(define total [x] (tax-rate x))\n';
      writeFileSync(helperPath, originalHelper, "utf8");
      writeFileSync(entryPath, entrySource, "utf8");

      const abi = new JsonAbi();
      const { sessionId } = (await send(abi, { op: "openSession" })).value as { sessionId: string };

      // Pin directly from disk contents.
      const pinRes = await send(abi, {
        op: "semantic_pin",
        sessionId,
        entryModuleId: "main.lisp",
        modules: [
          { sourceId: "helper.lisp", source: readFileSync(helperPath, "utf8") },
          { sourceId: "main.lisp", source: readFileSync(entryPath, "utf8") },
        ],
      });
      expect(pinRes.ok).toBe(true);
      const baseHandle = (pinRes.value as Extract<SemanticPinResult, { ok: true }>).revision;

      // Derive candidate in memory with tax-rate = x + 10.
      const tryRes = await send(abi, {
        op: "semantic_try",
        sessionId,
        base: baseHandle,
        edits: [
          {
            kind: "replace-source",
            moduleId: "helper.lisp",
            source: "(export tax-rate)\n(define tax-rate [x] (+ x 10))\n",
          },
        ],
      });
      expect(tryRes.ok).toBe(true);
      const candHandle = (tryRes.value as Extract<SemanticTryResult, { ok: true }>).revision;

      // Mutate helper.lisp on disk to match the candidate (+ 10) AFTER pinning!
      writeFileSync(helperPath, "(export tax-rate)\n(define tax-rate [x] (+ x 10))\n", "utf8");

      // Pinned comparison MUST still observe the original pinned helper (+ 5 vs + 10).
      const cmpRes = await send(abi, {
        op: "semantic_compare",
        sessionId,
        left: baseHandle,
        right: candHandle,
        observation: { moduleId: "main.lisp", exportName: "total" },
        cases: [{ id: "c1", args: [{ kind: "int", value: 100 }] }],
      });
      expect(cmpRes.ok).toBe(true);
      const report = (cmpRes.value as Extract<SemanticCompareOpResult, { ok: true }>).report;
      expect(report.changed).toBe(1);
      expect(report.witnesses[0]).toMatchObject({
        caseId: "c1",
        left: { kind: "value", value: { kind: "int", value: 105 } },
        right: { kind: "value", value: { kind: "int", value: 110 } },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reset and close invalidate semantic handles independently of transaction snapshots", async () => {
    const abi = new JsonAbi();
    const { sessionId } = (await send(abi, { op: "openSession" })).value as { sessionId: string };

    // 1. Pin a semantic revision in session.
    const pinRes = await send(abi, {
      op: "semantic_pin",
      sessionId,
      entryModuleId: "main.lisp",
      modules: [{ sourceId: "main.lisp", source: "(export f)\n(define f [x] (+ x 1))\n" }],
    });
    expect(pinRes.ok).toBe(true);
    const preResetHandle = (pinRes.value as Extract<SemanticPinResult, { ok: true }>).revision;

    // 2. Mutate session-scoped transaction store (#sessionTxStores) with a committed definition.
    const branchesBefore = await send(abi, { op: "listBranches", sessionId });
    expect(branchesBefore.ok).toBe(true);
    const initialHead = (
      branchesBefore.value as { branches: { name: string; head: string }[] }
    ).branches[0]!.head;

    const txRes = await send(abi, {
      op: "submitTransaction",
      sessionId,
      branch: "main",
      baseSnapshot: initialHead,
      operationClass: "impl-edit",
      operations: [
        {
          kind: "add",
          qualifiedName: "scratch.lisp::ephemeral-def",
          source: "(define ephemeral-def 999)",
        },
      ],
    });
    expect(txRes.ok).toBe(true);
    const snapBeforeReset = await send(abi, { op: "getSnapshot", sessionId, branch: "main" });
    expect(snapBeforeReset.ok).toBe(true);
    expect(
      Object.keys((snapBeforeReset.value as { snapshot: { bindings: Record<string, string> } }).snapshot.bindings),
    ).toContain("scratch.lisp::ephemeral-def");

    // 3. Reset the session.
    const resetRes = await send(abi, { op: "resetSession", sessionId });
    expect(resetRes.ok).toBe(true);

    // Pre-reset revision handle MUST be invalidated.
    const inspectAfterReset = await send(abi, {
      op: "semantic_inspect",
      sessionId,
      revision: preResetHandle,
    });
    expect(inspectAfterReset.ok).toBe(false);
    expect(inspectAfterReset).toMatchObject({
      ok: false,
      value: { ok: false, code: "semantic/unknown-revision" },
    });

    // Preserve the ordinary host transaction snapshot across a reset.
    const snapAfterReset = await send(abi, { op: "getSnapshot", sessionId, branch: "main" });
    expect(snapAfterReset.ok).toBe(true);
    expect(
      Object.keys((snapAfterReset.value as { snapshot: { bindings: Record<string, string> } }).snapshot.bindings),
    ).toContain("scratch.lisp::ephemeral-def");

    // 4. Pin again and commit another tx, then closeSession.
    const pinRes2 = await send(abi, {
      op: "semantic_pin",
      sessionId,
      entryModuleId: "main.lisp",
      modules: [{ sourceId: "main.lisp", source: "(export f)\n(define f [x] (+ x 2))\n" }],
    });
    expect(pinRes2.ok).toBe(true);
    const preCloseHandle = (pinRes2.value as Extract<SemanticPinResult, { ok: true }>).revision;
    expect(preCloseHandle.id).not.toBe(preResetHandle.id);

    const closeRes = await send(abi, { op: "closeSession", sessionId });
    expect(closeRes.ok).toBe(true);

    // Closed session fails closed at ABI boundary AND directly on TsLanguageHost.
    const inspectAfterClose = await send(abi, {
      op: "semantic_inspect",
      sessionId,
      revision: preCloseHandle,
    });
    expect(inspectAfterClose.ok).toBe(false);
    expect(inspectAfterClose).toMatchObject({
      ok: false,
      diagnostics: [{ code: "abi/unknown-session" }],
    });

    const directInspect = await abi.host.semanticInspect({
      sessionId,
      revision: preCloseHandle,
    });
    expect(directInspect.ok).toBe(false);
    if (!directInspect.ok) {
      expect(directInspect.code).toBe("semantic/invalid-request");
    }
  });

  it("isolates two independent JsonAbi sessions and never falls back to #defaultTxStore on unknown or omitted sessionId", async () => {
    const sharedHost = new TsLanguageHost();
    const abiA = new JsonAbi(sharedHost);
    const abiB = new JsonAbi(sharedHost);

    const { sessionId: sessionA } = (await send(abiA, { op: "openSession" })).value as {
      sessionId: string;
    };
    const { sessionId: sessionB } = (await send(abiB, { op: "openSession" })).value as {
      sessionId: string;
    };

    const pinA = await send(abiA, {
      op: "semantic_pin",
      sessionId: sessionA,
      entryModuleId: "a.lisp",
      modules: [{ sourceId: "a.lisp", source: "(export val)\n(define val [x] (+ x 1))\n" }],
    });
    expect(pinA.ok).toBe(true);
    const handleA = (pinA.value as Extract<SemanticPinResult, { ok: true }>).revision;

    const pinB = await send(abiB, {
      op: "semantic_pin",
      sessionId: sessionB,
      entryModuleId: "b.lisp",
      modules: [{ sourceId: "b.lisp", source: "(export val)\n(define val [x] (+ x 2))\n" }],
    });
    expect(pinB.ok).toBe(true);
    const handleB = (pinB.value as Extract<SemanticPinResult, { ok: true }>).revision;

    // Session B cannot inspect, try, compare, or discard Session A's handle.
    expect(
      await send(abiB, { op: "semantic_inspect", sessionId: sessionB, revision: handleA }),
    ).toMatchObject({
      ok: false,
      value: { ok: false, code: "semantic/unknown-revision" },
    });

    expect(
      await send(abiB, {
        op: "semantic_try",
        sessionId: sessionB,
        base: handleA,
        edits: [{ kind: "replace-source", moduleId: "a.lisp", source: "(export val)\n(define val [x] x)\n" }],
      }),
    ).toMatchObject({
      ok: false,
      value: { ok: false, code: "semantic/unknown-revision" },
    });

    expect(
      await send(abiB, {
        op: "semantic_compare",
        sessionId: sessionB,
        left: handleA,
        right: handleB,
        observation: { moduleId: "b.lisp", exportName: "val" },
        cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      }),
    ).toMatchObject({
      ok: false,
      value: { ok: false, code: "semantic/unknown-revision" },
    });

    const crossDiscard = await send(abiB, {
      op: "semantic_discard",
      sessionId: sessionB,
      revision: handleA,
    });
    expect(crossDiscard.ok).toBe(true);
    expect(crossDiscard.value).toMatchObject({ ok: true, discarded: false });

    // Session A's handle is still intact after Session B attempted to discard it.
    expect(
      await send(abiA, { op: "semantic_inspect", sessionId: sessionA, revision: handleA }),
    ).toMatchObject({ ok: true });

    // Omitted or unknown sessionId fails closed at JsonAbi AND directly on TsLanguageHost (never falls back to #defaultTxStore).
    expect(
      await send(abiA, { op: "semantic_inspect", revision: handleA }),
    ).toMatchObject({
      ok: false,
      diagnostics: [{ code: "abi/invalid-request" }],
    });

    expect(
      await send(abiA, { op: "semantic_inspect", sessionId: "nonexistent-session", revision: handleA }),
    ).toMatchObject({
      ok: false,
      diagnostics: [{ code: "abi/unknown-session" }],
    });

    const directOmitted = await sharedHost.semanticInspect({
      sessionId: "",
      revision: handleA,
    });
    expect(directOmitted.ok).toBe(false);
    if (!directOmitted.ok) {
      expect(directOmitted.code).toBe("semantic/invalid-request");
    }

    const directUnknown = await sharedHost.semanticPin({
      sessionId: "unknown-session",
      entryModuleId: "a.lisp",
      modules: [{ sourceId: "a.lisp", source: "(define x 1)" }],
    });
    expect(directUnknown.ok).toBe(false);
    if (!directUnknown.ok) {
      expect(directUnknown.code).toBe("semantic/invalid-request");
    }

    // Default tx store remains untouched by session-scoped semantic operations.
    const defaultSnap = await sharedHost.getSnapshot({});
    expect(Object.keys(defaultSnap.snapshot?.bindings ?? {})).toEqual([]);
  });

  it("discovers withheld meals:10000 via semantic_distinguish and exports/validates/rejects proposals via semantic_propose over JsonAbi", async () => {
    const beforeDisk = snapshotDirectoryDigests(EXPENSE_TRIAL_DIR);
    const abi = new JsonAbi();
    const { sessionId } = (await send(abi, { op: "openSession" })).value as { sessionId: string };

    const baseGraph = loadExpenseGraph("base");
    expect(
      (
        await send(abi, {
          op: "loadSourceBundle",
          sessionId,
          sources: baseGraph.map((m) => ({
            sourceId: m.sourceId,
            source: m.source,
            kind: m.kind,
          })),
        })
      ).ok,
    ).toBe(true);

    const branchesBefore = await send(abi, { op: "listBranches", sessionId });
    const initialBranchHead = (
      branchesBefore.value as { branches: { name: string; head: string }[] }
    ).branches[0]!.head;

    // 1. Pin base, derive Candidate A and Candidate B.
    const pinBase = await send(abi, {
      op: "semantic_pin",
      sessionId,
      entryModuleId: "observe.lisp",
      label: "expense-base",
    });
    expect(pinBase.ok).toBe(true);
    const baseHandle = (pinBase.value as Extract<SemanticPinResult, { ok: true }>).revision;

    const candAPolicy = loadExpenseGraph("candidate-a").find((m) => m.sourceId === "policy.lisp")!.source;
    const candBPolicy = loadExpenseGraph("candidate-b").find((m) => m.sourceId === "policy.lisp")!.source;

    const tryA = await send(abi, {
      op: "semantic_try",
      sessionId,
      base: baseHandle,
      label: "candidate-a",
      edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candAPolicy }],
    });
    expect(tryA.ok).toBe(true);
    const handleA = (tryA.value as Extract<SemanticTryResult, { ok: true }>).revision;

    const tryB = await send(abi, {
      op: "semantic_try",
      sessionId,
      base: baseHandle,
      label: "candidate-b",
      edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candBPolicy }],
    });
    expect(tryB.ok).toBe(true);
    const handleB = (tryB.value as Extract<SemanticTryResult, { ok: true }>).revision;

    // 2. semantic_distinguish between Candidate A and Candidate B with 10000 withheld from seedCases.
    const withheldCases = createExpenseCasesWithout(10000).map((c) => ({ id: c.id, args: c.args }));
    const distinguishRes = await send(abi, {
      op: "semantic_distinguish",
      sessionId,
      left: handleA,
      right: handleB,
      observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
      argDomains: [
        { kind: "int", min: 0 },
        {
          kind: "finite",
          values: EXPENSE_CATEGORIES.map((category) => ({ kind: "string", value: category })),
        },
      ],
      seedCases: withheldCases,
    });
    expect(distinguishRes.ok).toBe(true);
    const distVal = distinguishRes.value as Extract<SemanticDistinguishOpResult, { ok: true }>;
    expect(distVal.report.status).toBe("complete");
    expect(distVal.report.scope).toBe("generated");
    expect(distVal.report.smallestObservedWitness).not.toBeNull();
    expect(distVal.report.smallestObservedWitness!.args).toEqual([
      { kind: "int", value: 10000 },
      { kind: "string", value: "meals" },
    ]);
    expect(distVal.report.smallestObservedWitness!.left.kind).toBe("value");
    expect(distVal.report.smallestObservedWitness!.right.kind).toBe("value");
    if (
      distVal.report.smallestObservedWitness!.left.kind === "value" &&
      distVal.report.smallestObservedWitness!.right.kind === "value"
    ) {
      expect(decodeSemanticExpenseObservation(distVal.report.smallestObservedWitness!.left.value)).toEqual(
        EXPENSE_EXPECTED_ROWS["candidate-a"]["meals:10000"],
      );
      expect(decodeSemanticExpenseObservation(distVal.report.smallestObservedWitness!.right.value)).toEqual(
        EXPENSE_EXPECTED_ROWS["candidate-b"]["meals:10000"],
      );
    }

    // 3. Compare base vs candidate-a on the full 32-case corpus, then build an export-only proposal.
    const fullCases = createExpenseCases().map((c) => ({ id: c.id, args: c.args }));
    const cmpRes = await send(abi, {
      op: "semantic_compare",
      sessionId,
      left: baseHandle,
      right: handleA,
      observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
      cases: fullCases,
    });
    expect(cmpRes.ok).toBe(true);
    const cmpReport = (cmpRes.value as Extract<SemanticCompareOpResult, { ok: true }>).report;

    const forged = await send(abi, {
      op: "semantic_propose", sessionId, base: baseHandle, candidate: handleA,
      observation: cmpReport.observation, cases: fullCases,
      comparison: { ...cmpReport, changed: 1, equal: 31, witnesses: cmpReport.witnesses.slice(0, 1) },
    });
    expect(forged).toMatchObject({ ok: false, value: { code: "semantic/mismatched-evidence" } });

    const proposeRes = await send(abi, {
      op: "semantic_propose",
      sessionId,
      base: baseHandle,
      candidate: handleA,
      evidence: cmpReport.comparisonDigest,
      distinguishingCaseId: "meals:10000",
      ownerQuestion: "Should a $100.00 meal require manager approval?",
      ownerAnswer: {
        answer: "No — keep strict > $100.00 threshold.",
        chosenCandidateLabel: "candidate-a",
        decidedBy: "policy-owner",
        scripted: true,
      },
    });
    expect(proposeRes.ok).toBe(true);
    const proposed = proposeRes.value as Extract<SemanticProposeOpResult, { ok: true }>;
    expect(proposed.proposal).toBeDefined();
    const proposal: SemanticReviewProposal = proposed.proposal!;
    expect(proposal.exportOnly).toBe(true);
    expect(proposal.transactionHandoff).toMatchObject({
      mode: "export-only",
      requiresRevalidation: true,
      mutatesStore: false,
    });
    expect(proposal.proposedImplementationEdits.map((e) => e.moduleId)).toEqual(["policy.lisp"]);
    expect(proposal.dependencyDigests.some((d) => d.moduleId === "observe.lisp" && d.role === "module")).toBe(true);
    expect(proposal.distinguishingWitness?.caseId).toBe("meals:10000");
    expect(proposal.policyFingerprint).toMatch(/^policy:v1:[0-9a-f]{64}$/);
    expect(proposed.validation).toEqual({
      ok: true,
      proposalDigest: proposal.proposalDigest,
      exportOnly: true,
    });

    // 4. Validate mode accepts the exported proposal against the same pinned heads.
    const revalidateOk = await send(abi, {
      op: "semantic_propose",
      sessionId,
      base: baseHandle,
      candidate: handleA,
      comparison: cmpReport,
      cases: fullCases,
      validateProposal: proposal,
    });
    expect(revalidateOk.ok).toBe(true);
    expect(revalidateOk.value).toMatchObject({
      ok: true,
      validation: { ok: true, proposalDigest: proposal.proposalDigest, exportOnly: true },
    });

    // 5. Reject stale proposal when base advances to a new pinned revision.
    const staleTry = await send(abi, {
      op: "semantic_try",
      sessionId,
      base: baseHandle,
      edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: candBPolicy }],
    });
    expect(staleTry.ok).toBe(true);
    const movedBaseHandle = (staleTry.value as Extract<SemanticTryResult, { ok: true }>).revision;

    const staleRes = await send(abi, {
      op: "semantic_propose",
      sessionId,
      base: movedBaseHandle,
      candidate: handleA,
      validateProposal: proposal,
    });
    expect(staleRes.ok).toBe(false);
    expect(staleRes).toMatchObject({
      ok: false,
      value: { ok: false, code: "semantic/stale-proposal" },
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ code: "semantic/stale-proposal", severity: "error" }),
      ]),
    });

    // 6. Reject altered transitive dependency when an unedited module (observe.lisp) changes.
    const origObserve = baseGraph.find((m) => m.sourceId === "observe.lisp")!.source;
    const alteredObserveTry = await send(abi, {
      op: "semantic_try",
      sessionId,
      base: baseHandle,
      edits: [
        {
          kind: "replace-source",
          moduleId: "observe.lisp",
          source: `${origObserve}\n; dependency drift comment\n`,
        },
      ],
    });
    expect(alteredObserveTry.ok).toBe(true);
    const alteredBaseHandle = (alteredObserveTry.value as Extract<SemanticTryResult, { ok: true }>).revision;

    const alteredDepRes = await send(abi, {
      op: "semantic_propose",
      sessionId,
      base: alteredBaseHandle,
      candidate: handleA,
      validateProposal: proposal,
    });
    expect(alteredDepRes.ok).toBe(false);
    expect(alteredDepRes.diagnostics.some((d) => d.code === "semantic/altered-dependency")).toBe(true);

    // 7. Reject silent requirement/test module rewrite in build mode (when policy.lisp is declared a requirement module).
    const reqRewriteRes = await send(abi, {
      op: "semantic_propose",
      sessionId,
      base: baseHandle,
      candidate: handleA,
      observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
      comparison: cmpReport,
      cases: fullCases,
      requirementModuleIds: ["policy.lisp"],
    });
    expect(reqRewriteRes.ok).toBe(false);
    expect(reqRewriteRes).toMatchObject({
      ok: false,
      value: { ok: false, code: "semantic/requirement-rewrite-rejected" },
      diagnostics: [{ code: "semantic/requirement-rewrite-rejected", severity: "error" }],
    });

    // 8. Reject unknown/post-discard handles cleanly for both semantic_distinguish and semantic_propose.
    await send(abi, { op: "semantic_discard", sessionId, revision: handleB });
    expect(
      await send(abi, {
        op: "semantic_distinguish",
        sessionId,
        left: handleA,
        right: handleB,
        observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
        argDomains: [{ kind: "int", min: 0 }],
      }),
    ).toMatchObject({
      ok: false,
      value: { ok: false, code: "semantic/unknown-revision" },
    });
    expect(
      await send(abi, {
        op: "semantic_propose",
        sessionId,
        base: baseHandle,
        candidate: handleB,
        validateProposal: proposal,
      }),
    ).toMatchObject({
      ok: false,
      value: { ok: false, code: "semantic/unknown-revision" },
    });

    // 9. Verify ZERO mutations to branches or disk files.
    const branchesAfter = await send(abi, { op: "listBranches", sessionId });
    expect(
      (branchesAfter.value as { branches: { name: string; head: string }[] }).branches[0]!.head,
    ).toBe(initialBranchHead);
    expect(snapshotDirectoryDigests(EXPENSE_TRIAL_DIR)).toEqual(beforeDisk);
  });
});
