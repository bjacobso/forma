/**
 * Card 4A · Read-only, bounded-session inspection SDK for examples/verified-ledger.
 *
 * Exposes the 6 frozen G3 read-only operations over validated dual-interpretation
 * reports and in-memory Forma transition revisions:
 *   1. openReport
 *   2. selectRevision
 *   3. inspectLaw
 *   4. replayCase
 *   5. compareRevisions
 *   6. closeSession
 *
 * Accounting vocabulary stays strictly inside examples/verified-ledger/sdk/.
 * All revision mutations and repair patches are applied in memory only.
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GRID_SPEC } from "../contract.ts";
import { validateReport } from "../fixtures/report/schema.mjs";
import { buildRevision } from "../revisions/index.mjs";
import {
  evaluateTransfer,
  evaluateTransferBatch,
  loadTransitionSource,
} from "../evaluator/index.mjs";
import {
  compareObservationLists,
  summarizeRevisionComparison,
} from "../compare/index.mjs";
import {
  computeRevisionObligationHashes,
  createEvidenceStore,
  ingestRecordedEvidence,
  verifyRepairPatch,
} from "../evidence/engine.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_RECORDED_REPORT_PATH = resolve(
  __dirname,
  "../fixtures/report/recorded-run.json",
);
const DEFAULT_LAWS_PATH = resolve(__dirname, "../laws.lisp");

export const MAX_SESSIONS = 16;
export const SESSION_TTL_MS = 15 * 60 * 1000;
export const SUPPORTED_REVISION_IDS = Object.freeze([
  "base",
  "M1",
  "M2",
  "M3",
  "repaired",
]);

function enumerateGridInputs() {
  const cases = [];
  for (const debitBefore of GRID_SPEC.debitBefore) {
    for (const creditBefore of GRID_SPEC.creditBefore) {
      for (const amount of GRID_SPEC.amount) {
        for (const sameAccount of GRID_SPEC.sameAccount) {
          cases.push(
            Object.freeze({ debitBefore, creditBefore, amount, sameAccount }),
          );
        }
      }
    }
  }
  return Object.freeze(cases);
}

const CANONICAL_GRID_INPUTS = enumerateGridInputs();

/**
 * Returns the absolute path to the frozen G3 recorded report fixture.
 */
export function getDefaultRecordedReportPath() {
  return DEFAULT_RECORDED_REPORT_PATH;
}

/**
 * Creates a read-only, bounded-session ledger inspection client.
 *
 * @param {{
 *   maxSessions?: number,
 *   sessionTtlMs?: number,
 *   now?: () => number,
 *   transitionPath?: string,
 *   transitionSource?: string,
 * }} [options]
 */
export function createLedgerInspectionClient(options = {}) {
  const maxSessions = options.maxSessions ?? MAX_SESSIONS;
  const sessionTtlMs = options.sessionTtlMs ?? SESSION_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const transitionPath = options.transitionPath;
  const explicitTransitionSource = options.transitionSource;
  const lawsPath = options.lawsPath ?? DEFAULT_LAWS_PATH;
  const explicitLawsSource = options.lawsSource;

  if (!Number.isInteger(maxSessions) || maxSessions < 1) {
    throw new RangeError(`maxSessions must be a positive integer, got ${String(maxSessions)}.`);
  }
  if (typeof sessionTtlMs !== "number" || !Number.isFinite(sessionTtlMs) || sessionTtlMs <= 0) {
    throw new RangeError(`sessionTtlMs must be a positive finite number, got ${String(sessionTtlMs)}.`);
  }

  const sessions = new Map();
  let sessionCounter = 0;

  function pruneExpiredSessions() {
    const current = now();
    for (const [handle, session] of sessions.entries()) {
      if (current - session.lastAccessedAt > sessionTtlMs) {
        sessions.delete(handle);
      }
    }
  }

  function resolveSession(handle) {
    pruneExpiredSessions();
    if (typeof handle !== "string" || !sessions.has(handle)) {
      return {
        ok: false,
        errorCode: "STALE_SESSION",
        message: `Session handle "${String(handle)}" is unknown, closed, or expired.`,
      };
    }
    const session = sessions.get(handle);
    session.lastAccessedAt = now();
    return { ok: true, session };
  }

  function getBaseTransitionSource() {
    if (typeof explicitTransitionSource === "string") {
      return explicitTransitionSource;
    }
    return loadTransitionSource(transitionPath).source;
  }

  function getLawsSource() {
    if (typeof explicitLawsSource === "string") {
      return explicitLawsSource;
    }
    return readFileSync(lawsPath, "utf8");
  }

  function resolveRevision(session, revisionId) {
    if (typeof revisionId !== "string" || !SUPPORTED_REVISION_IDS.includes(revisionId)) {
      return {
        ok: false,
        errorCode: "UNKNOWN_REVISION",
        message: `Unknown revisionId "${String(revisionId)}". Supported revisions: ${SUPPORTED_REVISION_IDS.join(", ")}.`,
      };
    }

    if (session.revisions.has(revisionId)) {
      return { ok: true, revision: session.revisions.get(revisionId) };
    }

    const expectedBaseSha256 = session.report.sources.transitionHash;

    if (revisionId === "repaired") {
      const repairAttempt = Array.isArray(session.report.repairAttempts)
        ? session.report.repairAttempts.find(
            (attempt) =>
              attempt &&
              attempt.status === "repaired" &&
              attempt.patch &&
              typeof attempt.patch === "object",
          )
        : null;

      if (!repairAttempt) {
        return {
          ok: false,
          errorCode: "REPAIR_UNAVAILABLE",
          message: "Report does not contain a validated repair patch.",
        };
      }

      const m1Result = resolveRevision(session, "M1");
      if (!m1Result.ok) {
        return m1Result;
      }

      const verifiedPatch = verifyRepairPatch(m1Result.revision.source, repairAttempt.patch);
      if (!verifiedPatch.ok) {
        return {
          ok: false,
          errorCode: verifiedPatch.errorCode,
          message: verifiedPatch.message,
        };
      }
      const patch = repairAttempt.patch;
      const revision = Object.freeze({
        id: "repaired",
        parentId: "M1",
        baseSha256: m1Result.revision.sha256,
        source: verifiedPatch.repairedSource,
        sha256: verifiedPatch.repairedSourceSha256,
        sourceSha256: verifiedPatch.repairedSourceSha256,
        edits: Object.freeze([
          Object.freeze({
            targetForm: patch.targetForm,
            span: structuredClone(patch.span),
            beforeText: patch.beforeText,
            afterText: patch.afterText,
          }),
        ]),
      });
      session.revisions.set("repaired", revision);
      return { ok: true, revision };
    }

    try {
      const baseSource = getBaseTransitionSource();
      const revision = buildRevision(baseSource, revisionId, { expectedBaseSha256 });
      session.revisions.set(revisionId, revision);
      return { ok: true, revision };
    } catch (error) {
      return {
        ok: false,
        errorCode: error?.code ?? "REVISION_BUILD_FAILED",
        message: error?.message ?? `Failed to build revision "${revisionId}".`,
      };
    }
  }

  async function getGridObservations(session, revisionId) {
    if (session.gridObservations.has(revisionId)) {
      return { ok: true, observations: session.gridObservations.get(revisionId) };
    }
    const revResult = resolveRevision(session, revisionId);
    if (!revResult.ok) {
      return revResult;
    }
    const batch = await evaluateTransferBatch(revResult.revision.source, CANONICAL_GRID_INPUTS);
    session.gridObservations.set(revisionId, batch.observations);
    return { ok: true, observations: batch.observations };
  }

  /**
   * 1. Open and validate a normalized report object or JSON file path.
   */
  function openReport(reportOrPath, openOptions = {}) {
    pruneExpiredSessions();

    if (sessions.size >= maxSessions) {
      const message = `Maximum open sessions (${maxSessions}) reached; close an existing session first.`;
      return {
        ok: false,
        errorCode: "SESSION_LIMIT_EXCEEDED",
        message,
        errors: [{ code: "SESSION_LIMIT_EXCEEDED", path: "", message }],
      };
    }

    let report;
    if (typeof reportOrPath === "string" || reportOrPath instanceof URL) {
      let raw;
      try {
        raw = readFileSync(reportOrPath, "utf8");
      } catch (error) {
        const message = `Failed to read report at "${String(reportOrPath)}": ${error.message}`;
        return {
          ok: false,
          errorCode: "REPORT_READ_ERROR",
          message,
          errors: [{ code: "REPORT_READ_ERROR", path: "", message }],
        };
      }
      try {
        report = JSON.parse(raw);
      } catch (error) {
        const message = `Invalid report JSON at "${String(reportOrPath)}": ${error.message}`;
        return {
          ok: false,
          errorCode: "INVALID_REPORT_JSON",
          message,
          errors: [{ code: "INVALID_REPORT_JSON", path: "", message }],
        };
      }
    } else {
      try {
        report = structuredClone(reportOrPath);
      } catch {
        report = reportOrPath;
      }
    }

    const validation = validateReport(report, {
      expectedSources: openOptions.expectedSources,
      requireLiveEvidence: openOptions.requireLiveEvidence,
    });

    if (!validation.ok) {
      const firstError = validation.errors[0];
      return {
        ok: false,
        errorCode: firstError?.code ?? "INVALID_REPORT",
        message: firstError?.message ?? "Report failed schema or provenance validation.",
        errors: validation.errors,
      };
    }

    const evidenceStore = createEvidenceStore();
    if (Array.isArray(report.lawEvidence) && report.lawEvidence.length > 0) {
      let baseTransitionSource;
      try {
        baseTransitionSource = getBaseTransitionSource();
      } catch (error) {
        const message = `Failed to load base transition source: ${error?.message ?? String(error)}`;
        return {
          ok: false,
          errorCode: "REVISION_BUILD_FAILED",
          message,
          errors: [{ code: "REVISION_BUILD_FAILED", path: "sources.transitionHash", message }],
        };
      }
      const baseOb = computeRevisionObligationHashes({
        transitionSource: baseTransitionSource,
        lawsSource: getLawsSource(),
      });
      if (!baseOb.ok) {
        return {
          ok: false,
          errorCode: baseOb.errorCode,
          message: baseOb.message,
          errors: [{ code: baseOb.errorCode, path: "lawEvidence", message: baseOb.message }],
        };
      }
      const ingestedBase = ingestRecordedEvidence(evidenceStore, report.lawEvidence, {
        expectedRevisionSha256: report.sources?.transitionHash,
        expectedObligationHashes: baseOb.hashes,
        revisionId: "base",
      });
      if (!ingestedBase.ok) {
        return {
          ok: false,
          errorCode: ingestedBase.errorCode,
          message: ingestedBase.message,
          errors: [{ code: ingestedBase.errorCode, path: "lawEvidence", message: ingestedBase.message }],
        };
      }
    }

    const handle = `ledger-session-${++sessionCounter}-${randomBytes(4).toString("hex")}`;
    const timestamp = now();
    sessions.set(handle, {
      handle,
      createdAt: timestamp,
      lastAccessedAt: timestamp,
      report,
      activeRevisionId: report.revision.id,
      revisions: new Map(),
      gridObservations: new Map(),
      evidenceStore,
      m1EvidenceIndexed: false,
    });

    return {
      ok: true,
      handle,
      evidenceHash: report.evidenceHash,
      revisionId: report.revision.id,
      sources: structuredClone(report.sources),
      tools: structuredClone(report.tools),
      domain: structuredClone(report.domain),
      unresolvedAssumptions: [...report.unresolvedAssumptions],
    };
  }

  /**
   * 2. Select an in-memory revision ("base", "M1", "M2", "M3", or "repaired").
   */
  async function selectRevision(handle, revisionId) {
    const resolved = resolveSession(handle);
    if (!resolved.ok) return resolved;
    const { session } = resolved;

    const revResult = resolveRevision(session, revisionId);
    if (!revResult.ok) return revResult;
    const { revision } = revResult;

    session.activeRevisionId = revision.id;

    let changedCount = 0;
    let firstChangedKey = null;

    if (revision.id !== "base") {
      const baseGrid = await getGridObservations(session, "base");
      if (!baseGrid.ok) return baseGrid;
      const revGrid = await getGridObservations(session, revision.id);
      if (!revGrid.ok) return revGrid;

      const cmp = compareObservationLists(baseGrid.observations, revGrid.observations);
      changedCount = cmp.changedCount;
      firstChangedKey = cmp.firstDiff ? cmp.firstDiff.key : null;
    }

    return {
      ok: true,
      revisionId: revision.id,
      parentId: revision.parentId,
      sourceSha256: revision.sha256,
      edits: structuredClone(revision.edits),
      changedCount,
      firstChangedKey,
    };
  }

  /**
   * 3. Inspect per-law evidence rows for "base" or "M1" (exact lawId or law group).
   */
  function inspectLaw(handle, lawId, inspectOptions = {}) {
    const resolved = resolveSession(handle);
    if (!resolved.ok) return resolved;
    const { session } = resolved;

    if (typeof lawId !== "string" || lawId.trim().length === 0) {
      return {
        ok: false,
        errorCode: "UNKNOWN_LAW",
        message: "lawId must be a non-empty string.",
      };
    }

    const revisionId =
      inspectOptions.revisionId ??
      session.activeRevisionId ??
      session.report.revision.id ??
      "base";

    if (!SUPPORTED_REVISION_IDS.includes(revisionId)) {
      return {
        ok: false,
        errorCode: "UNKNOWN_REVISION",
        message: `Unknown revisionId "${String(revisionId)}". Supported revisions: ${SUPPORTED_REVISION_IDS.join(", ")}.`,
      };
    }

    const revResult = resolveRevision(session, revisionId);
    if (!revResult.ok) {
      return revResult;
    }
    const revision = revResult.revision;
    const revSha = revision.sourceSha256 ?? revision.sha256;

    // Lazily ingest M1 evidence ONLY if every row carries exact, matching
    // (revisionSha256, obligationHash) matching M1's independently reconstructed obligations.
    if (
      revisionId === "M1" &&
      !session.m1EvidenceIndexed &&
      Array.isArray(session.report.m1Summary?.evidence)
    ) {
      const m1Ob = computeRevisionObligationHashes({
        transitionSource: revision.source,
        lawsSource: getLawsSource(),
      });
      if (!m1Ob.ok) {
        return m1Ob;
      }
      const ingestedM1 = ingestRecordedEvidence(
        session.evidenceStore,
        session.report.m1Summary.evidence,
        {
          expectedRevisionSha256: revSha,
          expectedObligationHashes: m1Ob.hashes,
          revisionId: "M1",
        },
      );
      if (!ingestedM1.ok) {
        return ingestedM1;
      }
      session.m1EvidenceIndexed = true;
    }

    const lookup = session.evidenceStore.inspectLaw(
      { id: revisionId, sourceSha256: revSha },
      lawId,
    );
    if (!lookup.ok) {
      return lookup;
    }

    return {
      ok: true,
      revisionId,
      revisionSha256: revSha,
      lawId,
      provenance: "recorded-report",
      evidence: lookup.evidence,
    };
  }

  /**
   * 4. Replay a single transfer input through the real Forma evaluator.
   */
  async function replayCase(handle, revisionId, rawInput) {
    const resolved = resolveSession(handle);
    if (!resolved.ok) return resolved;
    const { session } = resolved;

    const revResult = resolveRevision(session, revisionId);
    if (!revResult.ok) return revResult;

    const observation = await evaluateTransfer(revResult.revision.source, rawInput);
    return {
      ok: true,
      revisionId: revResult.revision.id,
      key: observation.key,
      observation,
    };
  }

  /**
   * 5. Compare two revisions over the canonical 350-case grid using the Forma evaluator.
   */
  async function compareRevisions(handle, baseRevisionId, targetRevisionId) {
    const resolved = resolveSession(handle);
    if (!resolved.ok) return resolved;
    const { session } = resolved;

    const baseGrid = await getGridObservations(session, baseRevisionId);
    if (!baseGrid.ok) return baseGrid;

    const targetGrid = await getGridObservations(session, targetRevisionId);
    if (!targetGrid.ok) return targetGrid;

    const summary = summarizeRevisionComparison({
      revisionId: targetRevisionId,
      baseObservations: baseGrid.observations,
      revisionObservations: targetGrid.observations,
    });

    return {
      ok: true,
      baseRevisionId,
      targetRevisionId,
      totalCases: summary.total,
      changedCount: summary.changedCount,
      firstDiff: summary.firstDiff,
      conservationViolations: summary.conservationViolations,
    };
  }

  /**
   * 6. Explicitly close and invalidate a session handle.
   */
  function closeSession(handle) {
    pruneExpiredSessions();
    if (typeof handle !== "string" || !sessions.has(handle)) {
      return {
        ok: false,
        errorCode: "STALE_SESSION",
        message: `Session handle "${String(handle)}" is unknown, closed, or expired.`,
      };
    }
    sessions.delete(handle);
    return {
      ok: true,
      handle,
      closed: true,
    };
  }

  return Object.freeze({
    openReport,
    selectRevision,
    inspectLaw,
    replayCase,
    compareRevisions,
    closeSession,
  });
}
