import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  MAX_LAB_SESSIONS,
  computeReportEvidenceHash,
  createLabEngine,
  dispatchLabReplCommand,
} from "../src/cli/lab-commands.js";

const REPO_ROOT = realpathSync(resolve(import.meta.dirname, "../../.."));
const RECORDED_REPORT_REL = "examples/verified-ledger/fixtures/report/recorded-run.json";
const EXPECTED_EVIDENCE_HASH = "sha256:b96103b34bbd7b7e54874721d814568d191e772bba5cb1ce0c006b8848186a4b";

describe("lab-commands read-only inspection engine", () => {
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "forma-lab-cmd-")));
  const outsideRoot = realpathSync(mkdtempSync(join(tmpdir(), "forma-lab-outside-")));

  beforeAll(() => {
    writeFileSync(join(outsideRoot, "secret.json"), JSON.stringify({ secret: true }));
    symlinkSync(join(outsideRoot, "secret.json"), join(tempRoot, "escape-report.json"));
  });

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true });
    rmSync(outsideRoot, { recursive: true, force: true });
  });

  test("opens recorded-run.json and inspects base, M1, M2, M3, repaired, laws, replay, and compare", async () => {
    const lab = createLabEngine({ root: REPO_ROOT });
    try {
      const opened = await lab.openReport({ path: RECORDED_REPORT_REL });
      expect(opened).toMatchObject({
        ok: true,
        evidenceHash: EXPECTED_EVIDENCE_HASH,
        revisionId: "base",
        domain: { gridCases: 350, singleStepOnly: true },
      });
      if (!opened.ok) throw new Error("expected openReport to succeed");
      const { handle } = opened;
      expect(typeof handle).toBe("string");
      expect(opened.unresolvedAssumptions.length).toBeGreaterThanOrEqual(3);

      // selectRevision for base, M1, M2, M3, repaired
      expect(await lab.selectRevision({ handle, revisionId: "base" })).toMatchObject({
        ok: true,
        revisionId: "base",
        parentId: null,
        changedCount: 0,
        firstChangedKey: null,
      });
      expect(await lab.selectRevision({ handle, revisionId: "M1" })).toMatchObject({
        ok: true,
        revisionId: "M1",
        parentId: "base",
        changedCount: 50,
        firstChangedKey: "(1,0,1,false)",
      });
      expect(await lab.selectRevision({ handle, revisionId: "M2" })).toMatchObject({
        ok: true,
        revisionId: "M2",
        parentId: "base",
        changedCount: 20,
        firstChangedKey: "(1,0,1,false)",
      });
      expect(await lab.selectRevision({ handle, revisionId: "M3" })).toMatchObject({
        ok: true,
        revisionId: "M3",
        parentId: "base",
        changedCount: 50,
        firstChangedKey: "(1,0,1,false)",
      });
      expect(await lab.selectRevision({ handle, revisionId: "repaired" })).toMatchObject({
        ok: true,
        revisionId: "repaired",
        parentId: "M1",
        changedCount: 0,
        firstChangedKey: null,
      });
      expect(await lab.selectRevision({ handle, revisionId: "M99" })).toMatchObject({
        ok: false,
        errorCode: "UNKNOWN_REVISION",
      });

      // inspectLaw on base and M1
      const baseL2 = await lab.inspectLaw({ handle, lawId: "L2-conservation", revisionId: "base" });
      expect(baseL2).toMatchObject({
        ok: true,
        revisionId: "base",
        lawId: "L2-conservation",
      });
      if (baseL2.ok) {
        expect(baseL2.entries.map((e) => e.grade)).toEqual(["z3-unsat", "lean-checked"]);
      }

      const m1L2 = await lab.inspectLaw({ handle, lawId: "L2-conservation", revisionId: "M1" });
      expect(m1L2).toMatchObject({
        ok: true,
        revisionId: "M1",
        lawId: "L2-conservation",
      });
      if (m1L2.ok) {
        expect(m1L2.entries.map((e) => e.grade)).toEqual(["replayed-counterexample", "unknown"]);
        expect(m1L2.entries[0]?.model).toEqual({ a: 1, b: 0, n: 1, s: false });
      }

      // Group prefix lookup
      const groupL2 = await lab.inspectLaw({ handle, lawId: "L2", revisionId: "base" });
      expect(groupL2.ok).toBe(true);
      if (groupL2.ok) {
        expect(groupL2.entries.length).toBe(2);
      }

      // replayCase (1, 0, 1, false)
      const input = { debitBefore: 1, creditBefore: 0, amount: 1, sameAccount: false };
      const replayBase = await lab.replayCase({ handle, revisionId: "base", input });
      expect(replayBase).toMatchObject({
        ok: true,
        revisionId: "base",
        key: "(1,0,1,false)",
        observation: {
          outcome: "Success",
          debitAfter: 0,
          creditAfter: 1,
          postings: [-1, 1],
        },
      });

      const replayM1 = await lab.replayCase({ handle, revisionId: "M1", input });
      expect(replayM1).toMatchObject({
        ok: true,
        revisionId: "M1",
        key: "(1,0,1,false)",
        observation: {
          outcome: "Success",
          debitAfter: 0,
          creditAfter: 0,
          postings: [-1, 0],
        },
      });

      const replayRepaired = await lab.replayCase({ handle, revisionId: "repaired", input });
      expect(replayRepaired).toMatchObject({
        ok: true,
        revisionId: "repaired",
        key: "(1,0,1,false)",
        observation: {
          outcome: "Success",
          debitAfter: 0,
          creditAfter: 1,
          postings: [-1, 1],
        },
      });

      // Boundary diagnostic on out-of-domain input
      const boundary = await lab.replayCase({
        handle,
        revisionId: "base",
        input: { debitBefore: -1, creditBefore: 0, amount: 1, sameAccount: false },
      });
      expect(boundary).toMatchObject({
        ok: true,
        observation: {
          outcome: "BoundaryDiagnostic",
          postings: [],
          hostCalls: { attemptedPosts: 0, committedPosts: 0, deltas: [] },
        },
      });

      // compareRevisions
      const cmpM1 = await lab.compareRevisions({ handle, baseRevisionId: "base", targetRevisionId: "M1" });
      expect(cmpM1).toMatchObject({
        ok: true,
        baseRevisionId: "base",
        targetRevisionId: "M1",
        changedCount: 50,
        conservationViolations: 50,
        firstDiff: {
          key: "(1,0,1,false)",
        },
      });

      const cmpM3 = await lab.compareRevisions({ handle, baseRevisionId: "base", targetRevisionId: "M3" });
      expect(cmpM3).toMatchObject({
        ok: true,
        changedCount: 50,
        conservationViolations: 0,
      });

      const cmpRepaired = await lab.compareRevisions({
        handle,
        baseRevisionId: "base",
        targetRevisionId: "repaired",
      });
      expect(cmpRepaired).toMatchObject({
        ok: true,
        baseRevisionId: "base",
        targetRevisionId: "repaired",
        changedCount: 0,
        firstDiff: null,
        conservationViolations: 0,
      });

      // closeSession + subsequent STALE_SESSION
      expect(await lab.closeSession({ handle })).toEqual({ ok: true, handle, closed: true });
      expect(await lab.selectRevision({ handle, revisionId: "base" })).toMatchObject({
        ok: false,
        errorCode: "STALE_SESSION",
      });
      expect(await lab.closeSession({ handle })).toMatchObject({
        ok: false,
        errorCode: "STALE_SESSION",
      });
    } finally {
      lab.dispose();
    }
  });

  test("rejects path traversal, symlinks outside workspace, and oversized reports", async () => {
    const lab = createLabEngine({ root: tempRoot, maxReportBytes: 512 });
    try {
      const traversal = await lab.openReport({ path: "../../../etc/passwd" });
      expect(traversal).toMatchObject({ ok: false, errorCode: "PATH_OUTSIDE_WORKSPACE" });

      const absOutside = await lab.openReport({ path: join(outsideRoot, "secret.json") });
      expect(absOutside).toMatchObject({ ok: false, errorCode: "PATH_OUTSIDE_WORKSPACE" });

      const symlinkEscape = await lab.openReport({ path: "escape-report.json" });
      expect(symlinkEscape).toMatchObject({ ok: false, errorCode: "PATH_OUTSIDE_WORKSPACE" });

      writeFileSync(join(tempRoot, "huge.json"), "x".repeat(1024));
      const tooLarge = await lab.openReport({ path: "huge.json" });
      expect(tooLarge).toMatchObject({ ok: false, errorCode: "REPORT_TOO_LARGE" });
    } finally {
      lab.dispose();
    }
  });

  test("rejects stale reports, tampered evidence hashes, and fixtures when live evidence is required", async () => {
    const lab = createLabEngine({ root: REPO_ROOT });
    try {
      const staleExpected = await lab.openReport({
        path: RECORDED_REPORT_REL,
        expectedSources: {
          transitionHash: `sha256:${"0".repeat(64)}`,
        },
      });
      expect(staleExpected).toMatchObject({ ok: false, errorCode: "STALE_SOURCE_HASH" });

      const fixtureRejected = await lab.openReport({
        path: "examples/verified-ledger/fixtures/report/valid-report.fixture.json",
        requireLiveEvidence: true,
      });
      expect(fixtureRejected).toMatchObject({ ok: false, errorCode: "FIXTURE_NOT_ALLOWED" });

      const contradictory = await lab.openReport({
        path: "examples/verified-ledger/fixtures/report/invalid-contradictory-evidence.fixture.json",
      });
      expect(contradictory).toMatchObject({ ok: false, errorCode: "CONTRADICTORY_EVIDENCE" });
    } finally {
      lab.dispose();
    }
  });

  test("preserves unresolved/unknown/unavailable law evidence grades faithfully", async () => {
    const baseReport = JSON.parse(readFileSync(join(REPO_ROOT, RECORDED_REPORT_REL), "utf8"));
    const unresolvedReport = {
      ...baseReport,
      lawEvidence: [
        {
          lawId: "L2-conservation",
          obligationHash: `sha256:${createHash("sha256").update("L2-unresolved").digest("hex")}`,
          span: { file: "examples/verified-ledger/laws.lisp", startLine: 1, endLine: 1 },
          backend: "z3",
          translator: "forma-smtlib/v1",
          assumptions: ["admitted-single-step-domain"],
          grade: "unavailable",
          reason: "z3 binary not installed in offline mode",
        },
        {
          lawId: "L2-conservation",
          obligationHash: `sha256:${createHash("sha256").update("L2-unresolved").digest("hex")}`,
          span: { file: "examples/verified-ledger/laws.lisp", startLine: 1, endLine: 1 },
          backend: "lean",
          translator: "forma-lean/v1",
          assumptions: ["admitted-single-step-domain"],
          grade: "unknown",
          reason: "tactic timed out",
        },
      ],
    };
    unresolvedReport.evidenceHash = computeReportEvidenceHash(unresolvedReport);
    const unresolvedPath = join(tempRoot, "unresolved-report.json");
    writeFileSync(unresolvedPath, JSON.stringify(unresolvedReport, null, 2));

    const lab = createLabEngine({ root: tempRoot });
    try {
      const opened = await lab.openReport({ path: "unresolved-report.json" });
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error("expected unresolved report to open");

      const inspected = await lab.inspectLaw({
        handle: opened.handle,
        lawId: "L2-conservation",
        revisionId: "base",
      });
      expect(inspected).toMatchObject({
        ok: true,
        lawId: "L2-conservation",
        revisionId: "base",
        entries: [
          expect.objectContaining({
            backend: "z3",
            grade: "unavailable",
            reason: "z3 binary not installed in offline mode",
          }),
          expect.objectContaining({
            backend: "lean",
            grade: "unknown",
            reason: "tactic timed out",
          }),
        ],
      });
    } finally {
      lab.dispose();
    }
  });

  test("enforces max sessions limit, TTL expiration, and AbortSignal cancellation", async () => {
    let clock = 1_000_000;
    const lab = createLabEngine({
      root: REPO_ROOT,
      maxSessions: MAX_LAB_SESSIONS,
      sessionTtlMs: 1_000,
      now: () => clock,
    });
    try {
      const handles: string[] = [];
      for (let i = 0; i < MAX_LAB_SESSIONS; i++) {
        const res = await lab.openReport({ path: RECORDED_REPORT_REL });
        expect(res.ok).toBe(true);
        if (res.ok) handles.push(res.handle);
      }

      const overflow = await lab.openReport({ path: RECORDED_REPORT_REL });
      expect(overflow).toMatchObject({ ok: false, errorCode: "MAX_SESSIONS_EXCEEDED" });

      // Closing one allows another
      await lab.closeSession({ handle: handles[0]! });
      const reopened = await lab.openReport({ path: RECORDED_REPORT_REL });
      expect(reopened.ok).toBe(true);

      // Advance clock past TTL -> STALE_SESSION
      clock += 2_000;
      const expired = await lab.selectRevision({ handle: handles[1]!, revisionId: "base" });
      expect(expired).toMatchObject({ ok: false, errorCode: "STALE_SESSION" });

      // AbortSignal cancellation
      const controller = new AbortController();
      controller.abort();
      const abortedOpen = await lab.openReport({ path: RECORDED_REPORT_REL }, { signal: controller.signal });
      expect(abortedOpen).toMatchObject({ ok: false, errorCode: "ABORTED" });

      const fresh = await lab.openReport({ path: RECORDED_REPORT_REL });
      if (!fresh.ok) throw new Error("expected fresh open");
      const abortedCompare = await lab.compareRevisions(
        { handle: fresh.handle, baseRevisionId: "base", targetRevisionId: "M1" },
        { signal: controller.signal },
      );
      expect(abortedCompare).toMatchObject({ ok: false, errorCode: "ABORTED" });
    } finally {
      lab.dispose();
    }
  });

  test("dispatchLabReplCommand executes :lab commands and returns deterministic JSON", async () => {
    const lab = createLabEngine({ root: REPO_ROOT });
    try {
      const help = await dispatchLabReplCommand(lab, ":lab help");
      expect(help).toMatchObject({ ok: true, commands: expect.any(Array) });

      const opened = await dispatchLabReplCommand(lab, `:lab open ${RECORDED_REPORT_REL}`);
      expect(opened).toMatchObject({ ok: true, evidenceHash: EXPECTED_EVIDENCE_HASH });
      const handle = String(opened.handle);

      const rev = await dispatchLabReplCommand(lab, `:lab rev ${handle} M1`);
      expect(rev).toMatchObject({ ok: true, revisionId: "M1", changedCount: 50 });

      const law = await dispatchLabReplCommand(lab, `:lab law ${handle} L2-conservation M1`);
      expect(law).toMatchObject({ ok: true, lawId: "L2-conservation", revisionId: "M1" });

      const replay = await dispatchLabReplCommand(lab, `:lab replay ${handle} M1 1 0 1 false`);
      expect(replay).toMatchObject({
        ok: true,
        revisionId: "M1",
        key: "(1,0,1,false)",
        observation: { outcome: "Success", debitAfter: 0, creditAfter: 0 },
      });

      const cmp = await dispatchLabReplCommand(lab, `:lab compare ${handle} base M1`);
      expect(cmp).toMatchObject({ ok: true, changedCount: 50, conservationViolations: 50 });

      const closed = await dispatchLabReplCommand(lab, `:lab close ${handle}`);
      expect(closed).toEqual({ ok: true, handle, closed: true });

      const unknownCmd = await dispatchLabReplCommand(lab, ":lab nope");
      expect(unknownCmd).toMatchObject({ ok: false, errorCode: "INVALID_COMMAND" });
    } finally {
      lab.dispose();
    }
  });
});
