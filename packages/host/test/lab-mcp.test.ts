import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  computeReportEvidenceHash,
  createLabEngine,
  dispatchLabReplCommand,
} from "../src/cli/lab-commands.js";
import {
  LAB_MCP_TOOLS,
  createLabMcpHandler,
  createLabMcpServer,
} from "../src/cli/mcp-lab.js";

const REPO_ROOT = realpathSync(resolve(import.meta.dirname, "../../.."));
const RECORDED_REPORT_REL = "examples/verified-ledger/fixtures/report/recorded-run.json";
const EXPECTED_EVIDENCE_HASH = "sha256:b96103b34bbd7b7e54874721d814568d191e772bba5cb1ce0c006b8848186a4b";

function stripHandle(obj: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...obj };
  if ("handle" in copy) {
    copy.handle = "<handle>";
  }
  return copy;
}

describe("lab MCP server protocol and REPL parity", () => {
  const client = new Client({ name: "lab-mcp-test-client", version: "1.0.0" });
  const serverHandle = createLabMcpServer({ root: REPO_ROOT });
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "forma-lab-mcp-")));

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.content).toEqual([expect.objectContaining({ type: "text", text: expect.any(String) })]);
    return {
      isError: result.isError ?? false,
      structured: result.structuredContent as Record<string, any>,
    };
  };

  beforeAll(async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await serverHandle.server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterAll(async () => {
    await client.close();
    serverHandle.dispose();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("advertises all 6 read-only lab tools with strict schemas", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual([
      "lab_open_report",
      "lab_select_revision",
      "lab_inspect_law",
      "lab_replay_case",
      "lab_compare_revisions",
      "lab_close_session",
    ]);
    expect(LAB_MCP_TOOLS.map((t) => t.name)).toEqual(names);
    for (const tool of tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
  });

  test("executes real MCP protocol workflow against recorded-run.json", async () => {
    const opened = await callTool("lab_open_report", { path: RECORDED_REPORT_REL });
    expect(opened.isError).toBe(false);
    expect(opened.structured).toMatchObject({
      ok: true,
      evidenceHash: EXPECTED_EVIDENCE_HASH,
      revisionId: "base",
    });
    const handle = String(opened.structured.handle);

    const revBase = await callTool("lab_select_revision", { handle, revisionId: "base" });
    expect(revBase.isError).toBe(false);
    expect(revBase.structured).toMatchObject({ ok: true, revisionId: "base", changedCount: 0 });

    const revM1 = await callTool("lab_select_revision", { handle, revisionId: "M1" });
    expect(revM1.isError).toBe(false);
    expect(revM1.structured).toMatchObject({
      ok: true,
      revisionId: "M1",
      changedCount: 50,
      firstChangedKey: "(1,0,1,false)",
    });

    const revRepaired = await callTool("lab_select_revision", { handle, revisionId: "repaired" });
    expect(revRepaired.isError).toBe(false);
    expect(revRepaired.structured).toMatchObject({ ok: true, revisionId: "repaired", changedCount: 0 });

    const lawM1 = await callTool("lab_inspect_law", {
      handle,
      lawId: "L2-conservation",
      revisionId: "M1",
    });
    expect(lawM1.isError).toBe(false);
    expect(lawM1.structured.entries.map((e: { grade: string }) => e.grade)).toEqual([
      "replayed-counterexample",
      "unknown",
    ]);

    const replayM1 = await callTool("lab_replay_case", {
      handle,
      revisionId: "M1",
      input: { debitBefore: 1, creditBefore: 0, amount: 1, sameAccount: false },
    });
    expect(replayM1.isError).toBe(false);
    expect(replayM1.structured).toMatchObject({
      ok: true,
      key: "(1,0,1,false)",
      observation: { outcome: "Success", debitAfter: 0, creditAfter: 0, postings: [-1, 0] },
    });

    const cmpM1 = await callTool("lab_compare_revisions", {
      handle,
      baseRevisionId: "base",
      targetRevisionId: "M1",
    });
    expect(cmpM1.isError).toBe(false);
    expect(cmpM1.structured).toMatchObject({ ok: true, changedCount: 50, conservationViolations: 50 });

    const cmpRepaired = await callTool("lab_compare_revisions", {
      handle,
      baseRevisionId: "base",
      targetRevisionId: "repaired",
    });
    expect(cmpRepaired.isError).toBe(false);
    expect(cmpRepaired.structured).toMatchObject({ ok: true, changedCount: 0, conservationViolations: 0 });

    const closed = await callTool("lab_close_session", { handle });
    expect(closed.isError).toBe(false);
    expect(closed.structured).toEqual({ ok: true, handle, closed: true });

    // Stale handle after close
    const stale = await callTool("lab_select_revision", { handle, revisionId: "base" });
    expect(stale.isError).toBe(true);
    expect(stale.structured).toMatchObject({ ok: false, errorCode: "STALE_SESSION" });
  });

  test("rejects path traversal, schema violations, stale reports, and cancellation over MCP", async () => {
    const traversal = await callTool("lab_open_report", { path: "../../../etc/passwd" });
    expect(traversal.isError).toBe(true);
    expect(traversal.structured).toMatchObject({ ok: false, errorCode: "PATH_OUTSIDE_WORKSPACE" });

    const badSchema = await callTool("lab_open_report", {
      path: RECORDED_REPORT_REL,
      unexpectedFlag: true,
    });
    expect(badSchema.isError).toBe(true);
    expect(badSchema.structured).toMatchObject({ ok: false, errorCode: "INVALID_REQUEST" });

    const staleReport = await callTool("lab_open_report", {
      path: RECORDED_REPORT_REL,
      expectedSources: { transitionHash: `sha256:${"a".repeat(64)}` },
    });
    expect(staleReport.isError).toBe(true);
    expect(staleReport.structured).toMatchObject({ ok: false, errorCode: "STALE_SOURCE_HASH" });

    // Cancellation via AbortSignal on handler
    const handler = createLabMcpHandler({ root: REPO_ROOT });
    try {
      const controller = new AbortController();
      controller.abort();
      const aborted = await handler.handle(
        "lab_open_report",
        { path: RECORDED_REPORT_REL },
        { signal: controller.signal },
      );
      expect(aborted).toMatchObject({ ok: false, errorCode: "ABORTED" });
    } finally {
      handler.dispose();
    }
  });

  test("deterministic JSON parity between REPL dispatcher and MCP handler on all 5 core scenarios", async () => {
    const replLab = createLabEngine({ root: REPO_ROOT });
    const mcpHandler = createLabMcpHandler({ root: REPO_ROOT });

    try {
      // 1. base
      const rOpen = await dispatchLabReplCommand(replLab, `:lab open ${RECORDED_REPORT_REL}`);
      const mOpen = await mcpHandler.handle("lab_open_report", { path: RECORDED_REPORT_REL });
      expect(JSON.stringify(stripHandle(rOpen))).toBe(JSON.stringify(stripHandle(mOpen)));

      const rHandle = String(rOpen.handle);
      const mHandle = String(mOpen.handle);

      const rBaseRev = await dispatchLabReplCommand(replLab, `:lab rev ${rHandle} base`);
      const mBaseRev = await mcpHandler.handle("lab_select_revision", { handle: mHandle, revisionId: "base" });
      expect(JSON.stringify(rBaseRev)).toBe(JSON.stringify(mBaseRev));

      const rBaseLaw = await dispatchLabReplCommand(replLab, `:lab law ${rHandle} L2-conservation base`);
      const mBaseLaw = await mcpHandler.handle("lab_inspect_law", {
        handle: mHandle,
        lawId: "L2-conservation",
        revisionId: "base",
      });
      expect(JSON.stringify(rBaseLaw)).toBe(JSON.stringify(mBaseLaw));

      const rBaseReplay = await dispatchLabReplCommand(replLab, `:lab replay ${rHandle} base 1 0 1 false`);
      const mBaseReplay = await mcpHandler.handle("lab_replay_case", {
        handle: mHandle,
        revisionId: "base",
        input: { debitBefore: 1, creditBefore: 0, amount: 1, sameAccount: false },
      });
      expect(JSON.stringify(rBaseReplay)).toBe(JSON.stringify(mBaseReplay));

      // 2. M1
      const rM1Rev = await dispatchLabReplCommand(replLab, `:lab rev ${rHandle} M1`);
      const mM1Rev = await mcpHandler.handle("lab_select_revision", { handle: mHandle, revisionId: "M1" });
      expect(JSON.stringify(rM1Rev)).toBe(JSON.stringify(mM1Rev));

      const rM1Law = await dispatchLabReplCommand(replLab, `:lab law ${rHandle} L2-conservation M1`);
      const mM1Law = await mcpHandler.handle("lab_inspect_law", {
        handle: mHandle,
        lawId: "L2-conservation",
        revisionId: "M1",
      });
      expect(JSON.stringify(rM1Law)).toBe(JSON.stringify(mM1Law));

      const rM1Replay = await dispatchLabReplCommand(replLab, `:lab replay ${rHandle} M1 1 0 1 false`);
      const mM1Replay = await mcpHandler.handle("lab_replay_case", {
        handle: mHandle,
        revisionId: "M1",
        input: { debitBefore: 1, creditBefore: 0, amount: 1, sameAccount: false },
      });
      expect(JSON.stringify(rM1Replay)).toBe(JSON.stringify(mM1Replay));

      const rM1Cmp = await dispatchLabReplCommand(replLab, `:lab compare ${rHandle} base M1`);
      const mM1Cmp = await mcpHandler.handle("lab_compare_revisions", {
        handle: mHandle,
        baseRevisionId: "base",
        targetRevisionId: "M1",
      });
      expect(JSON.stringify(rM1Cmp)).toBe(JSON.stringify(mM1Cmp));

      // 3. repaired
      const rRepRev = await dispatchLabReplCommand(replLab, `:lab rev ${rHandle} repaired`);
      const mRepRev = await mcpHandler.handle("lab_select_revision", { handle: mHandle, revisionId: "repaired" });
      expect(JSON.stringify(rRepRev)).toBe(JSON.stringify(mRepRev));

      const rRepReplay = await dispatchLabReplCommand(replLab, `:lab replay ${rHandle} repaired 1 0 1 false`);
      const mRepReplay = await mcpHandler.handle("lab_replay_case", {
        handle: mHandle,
        revisionId: "repaired",
        input: { debitBefore: 1, creditBefore: 0, amount: 1, sameAccount: false },
      });
      expect(JSON.stringify(rRepReplay)).toBe(JSON.stringify(mRepReplay));

      const rRepCmp = await dispatchLabReplCommand(replLab, `:lab compare ${rHandle} base repaired`);
      const mRepCmp = await mcpHandler.handle("lab_compare_revisions", {
        handle: mHandle,
        baseRevisionId: "base",
        targetRevisionId: "repaired",
      });
      expect(JSON.stringify(rRepCmp)).toBe(JSON.stringify(mRepCmp));

      // 4. stale report (tampered / invalid fixture)
      const stalePath = "examples/verified-ledger/fixtures/report/invalid-stale-source-hash.fixture.json";
      const rStale = await dispatchLabReplCommand(replLab, `:lab open ${stalePath}`);
      const mStale = await mcpHandler.handle("lab_open_report", { path: stalePath });
      expect(JSON.stringify(rStale)).toBe(JSON.stringify(mStale));

      // 5. unresolved evidence report
      const baseReport = JSON.parse(readFileSync(join(REPO_ROOT, RECORDED_REPORT_REL), "utf8"));
      const unresolvedReport = {
        ...baseReport,
        lawEvidence: [
          {
            lawId: "L2-conservation",
            obligationHash: `sha256:${createHash("sha256").update("L2-parity-unresolved").digest("hex")}`,
            span: { file: "examples/verified-ledger/laws.lisp", startLine: 1, endLine: 1 },
            backend: "z3",
            translator: "forma-smtlib/v1",
            assumptions: ["admitted-single-step-domain"],
            grade: "unavailable",
            reason: "z3 binary unavailable",
          },
        ],
      };
      unresolvedReport.evidenceHash = computeReportEvidenceHash(unresolvedReport);
      writeFileSync(join(tempRoot, "unresolved.json"), JSON.stringify(unresolvedReport, null, 2));

      const rUnresolvedLab = createLabEngine({ root: tempRoot });
      const mUnresolvedHandler = createLabMcpHandler({ root: tempRoot });
      try {
        const ruOpen = await dispatchLabReplCommand(rUnresolvedLab, ":lab open unresolved.json");
        const muOpen = await mUnresolvedHandler.handle("lab_open_report", { path: "unresolved.json" });
        expect(JSON.stringify(stripHandle(ruOpen))).toBe(JSON.stringify(stripHandle(muOpen)));

        const ruLaw = await dispatchLabReplCommand(
          rUnresolvedLab,
          `:lab law ${String(ruOpen.handle)} L2-conservation base`,
        );
        const muLaw = await mUnresolvedHandler.handle("lab_inspect_law", {
          handle: String(muOpen.handle),
          lawId: "L2-conservation",
          revisionId: "base",
        });
        expect(JSON.stringify(ruLaw)).toBe(JSON.stringify(muLaw));
      } finally {
        rUnresolvedLab.dispose();
        mUnresolvedHandler.dispose();
      }
    } finally {
      replLab.dispose();
      mcpHandler.dispose();
    }
  });
});
